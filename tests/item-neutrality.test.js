'use strict';

// Track B, B-03 (T-0487): the external item contract accepts two structurally
// different producers, and nothing in the contract, the schema or the
// ingestion code names either one's domain. See doc/track/TRACK-B.md, B-03,
// and this card's ### Refinement 2026-09-02 for the four decisions this file
// follows.
//
// WHAT THIS FILE OWNS: two fixtures
// (tests/fixtures/item-fixture-signal.js, tests/fixtures/item-fixture-run.js)
// and this test file. server/items.js, server/item-schema.v1.json,
// server/server.js, server/parser.js and tools/task.mjs are read here and
// never written — this card is expected to write no production code at all.
//
// WHAT THIS FILE DOES NOT DEMONSTRATE: the usefulness of either domain. The
// claim under test is narrower and purely about the INTERFACE — that it
// accepts two structurally different producers through one unmodified path.
//
// T-0151 (a second AGENT CLI driving the board's worker-execution interface)
// is a different surface, parked by the user, and is not touched, reused or
// released by anything here.

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { DEFAULT_FETCH_TIMEOUT_MS } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { SCHEMA_FILE, ATTENTION_CONTEXT_KEYS, readItems } = require('../server/items.js');

// NOT required at the top level, and deliberately so (T-0487 review round 1,
// criterion 4 / "neither is load-bearing for the other"): a top-level require
// of both fixtures means deleting either file takes down every test in this
// file, the surviving fixture's own included, at module load — before a
// single `it()` runs. Each test below requires only the fixture(s) it
// actually exercises, loaded lazily inside the test body, so that removing
// tests/fixtures/item-fixture-signal.js or tests/fixtures/item-fixture-run.js
// only fails the tests that name that fixture. The two structural-difference
// tests are the deliberate exception: a comparison inherently needs both
// operands, and they are expected to fail — at module load, same as any test
// here that requires a missing fixture — if either file is removed.
const SIGNAL_FIXTURE = './fixtures/item-fixture-signal.js';
const RUN_FIXTURE = './fixtures/item-fixture-run.js';
// The two attention-envelope fixtures (T-0509). Same lazy require for the same
// reason: removing either file must fail only the tests that name it.
const FULL_ENVELOPE_FIXTURE = './fixtures/attention-fixture-market.js';
const SPARSE_ENVELOPE_FIXTURE = './fixtures/attention-fixture-project.js';

const PRODUCER = path.join(__dirname, 'fixtures', 'item-producer.mjs');
const ITEMS_JS_PATH = path.join(__dirname, '..', 'server', 'items.js');

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

const activeServers = [];
const activeRoots = [];

function makeRoot() {
  const root = tempDir('briefboard-item-neutrality-');
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), BACKLOG_FIXTURE);
  return root;
}

async function setup() {
  const root = makeRoot();
  const server = await startBoard(root);
  activeServers.push(server);
  return { root, server, backlog: path.join(root, 'doc', 'backlog.md') };
}

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

// ---------------------------------------------------------------------------
// The derived vocabulary check — the deliverable that outlives either
// fixture. It computes its own terms from whatever payload it is handed
// rather than being told them (### Refinement 2026-09-02, decision 3), so a
// third producer added later is covered by construction.
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Every object key appearing anywhere in `value`, at any depth. */
function collectKeysDeep(value, into = new Set()) {
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      into.add(k);
      collectKeysDeep(v, into);
    }
  } else if (Array.isArray(value)) {
    for (const v of value) collectKeysDeep(v, into);
  }
  return into;
}

/**
 * Every key named under a `properties` object anywhere in a JSON Schema
 * document — the top-level contract plus every `$defs` entry, present or
 * future. Structural, not textual: a schema `description` is an English
 * sentence and is never read by this function, which is why a property
 * *named* `value` would trip this check while the word "value" used in a
 * description sentence (server/item-schema.v1.json has one) does not.
 */
function collectSchemaPropertyNames(node, into = new Set()) {
  if (isPlainObject(node)) {
    if (isPlainObject(node.properties)) {
      for (const k of Object.keys(node.properties)) into.add(k);
    }
    for (const v of Object.values(node)) collectSchemaPropertyNames(v, into);
  } else if (Array.isArray(node)) {
    for (const v of node) collectSchemaPropertyNames(v, into);
  }
  return into;
}

/**
 * `source` with every comment removed — block (`/* ... *​/`) and line
 * (`// ...`). What is left is identifiers and string literals, which is the
 * vocabulary the specification asks this check to police. Matching raw
 * source text instead would trip on an ordinary English word used in a
 * comment — server/items.js says "the review record" and "unit of work" in
 * prose — and a check that fires on those is exactly the one the brief warns
 * "gets silenced within a month".
 *
 * items.js has no regex literals and no `//` or `/*` inside a string
 * (checked by hand for this file), so a two-pass strip is sufficient; it does
 * not need to be a full tokenizer to be correct for the one file it reads.
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

function sourceContainsTerm(term, strippedSource) {
  const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  return re.test(strippedSource);
}

/**
 * `fixturePayload`'s domain vocabulary: every key it carries, minus the
 * contract's own key set (the schema's top-level properties plus the
 * evidence entry's `$defs.evidence.properties`). Computed, never
 * hand-written — the property this card exists to buy.
 */
function domainVocabularyOf(fixturePayload, contractKeys) {
  const keys = collectKeysDeep(fixturePayload);
  return [...keys].filter((k) => !contractKeys.has(k));
}

function loadSchema() {
  return JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8'));
}

function loadItemsSourceStripped() {
  return stripComments(fs.readFileSync(ITEMS_JS_PATH, 'utf8'));
}

/**
 * The keys that are briefboard's own rather than a producer's domain: the
 * schema's own properties, the evidence entry's, and — since T-0509 — the keys
 * of the attention envelope.
 *
 * The envelope is the one place where a word a producer sends is also a word
 * briefboard reads. It is read only when a producer declares the envelope
 * (`context.kind`), it is validated nowhere, and it is taken from what producers
 * already publish rather than invented here — so finding `recommendation` in
 * server/items.js is the convention being implemented, not the contract being
 * shaped around a fixture's domain, which is what this check exists to catch.
 * Subtracting the list is what keeps the check about domains: every other key a
 * fixture carries is still held against the schema and the ingestion path.
 */
function contractKeySetOf(schema) {
  const keys = new Set(Object.keys(schema.properties));
  for (const k of Object.keys(schema.$defs.evidence.properties)) keys.add(k);
  for (const k of ATTENTION_CONTEXT_KEYS) keys.add(k);
  return keys;
}

/** Throws if any term of `vocabulary` leaked into the schema or into items.js. */
function assertNoLeak(vocabulary, schemaPropertyNames, itemsSourceStripped, label) {
  for (const term of vocabulary) {
    assert.ok(
      !schemaPropertyNames.has(term),
      `${label}: "${term}" is a property name in ${path.basename(SCHEMA_FILE)} — the contract has been shaped ` +
        'around this fixture\'s domain'
    );
    assert.ok(
      !sourceContainsTerm(term, itemsSourceStripped),
      `${label}: "${term}" appears as an identifier or string literal in server/items.js — the ingestion path ` +
        'names this fixture\'s domain'
    );
  }
}

describe('the two B-03 fixtures are structurally different, asserted rather than assumed (T-0487)', () => {
  // Both tests in this describe are comparisons and genuinely need both
  // fixtures — unlike every other test below, which is written against one
  // fixture only. Removing either tests/fixtures/item-fixture-*.js is
  // therefore expected to fail these two (at require(), same as any missing
  // module); that is what a comparison test is, not either fixture being
  // load-bearing for the other's acceptance or vocabulary-neutrality claim.
  it('differ in evidence cardinality by an order of magnitude: many small entries against few large ones', () => {
    const { buildSignalItem, READING_COUNT } = require(SIGNAL_FIXTURE);
    const { buildRunItem } = require(RUN_FIXTURE);
    const signal = buildSignalItem();
    const run = buildRunItem();
    assert.strictEqual(signal.evidence.length, READING_COUNT);
    assert.ok(
      signal.evidence.length >= 10 * run.evidence.length,
      `signal fixture has ${signal.evidence.length} evidence entries, run fixture has ${run.evidence.length}; ` +
        'expected at least an order of magnitude apart'
    );
    const maxSignalRef = Math.max(...signal.evidence.map((e) => e.ref.length));
    const minRunRef = Math.min(...run.evidence.map((e) => e.ref.length));
    assert.ok(
      minRunRef > maxSignalRef,
      `run fixture's smallest evidence ref (${minRunRef} chars) is not larger than the signal fixture's largest ` +
        `(${maxSignalRef} chars); the fixtures would differ only in count, not in size`
    );
  });

  it('differ in shape: a point in time against a bounded interval', () => {
    const { buildSignalItem } = require(SIGNAL_FIXTURE);
    const { buildRunItem } = require(RUN_FIXTURE);
    const signal = buildSignalItem();
    const run = buildRunItem();
    assert.ok(Object.hasOwn(signal.context, 'observed_at'), 'signal fixture has no observed_at instant');
    assert.ok(
      !Object.hasOwn(signal.context, 'run_started_at') && !Object.hasOwn(signal.context, 'run_finished_at'),
      'signal fixture carries a bounded interval; it should carry only a moment'
    );
    assert.ok(
      Object.hasOwn(run.context, 'run_started_at') && Object.hasOwn(run.context, 'run_finished_at'),
      'run fixture has no bounded interval'
    );
    assert.ok(
      !Object.hasOwn(run.context, 'observed_at'),
      'run fixture carries a point-in-time observation; it should carry only an interval'
    );
  });
});

describe('the vocabulary check derives its own terms and finds no leak (T-0487)', () => {
  it("the signal fixture's domain vocabulary appears nowhere in the schema or in items.js", () => {
    const { buildSignalItem } = require(SIGNAL_FIXTURE);
    const schema = loadSchema();
    const contractKeys = contractKeySetOf(schema);
    const schemaPropertyNames = collectSchemaPropertyNames(schema);
    const itemsSourceStripped = loadItemsSourceStripped();
    const vocabulary = domainVocabularyOf(buildSignalItem(), contractKeys);
    // A check worth running has to find something. An empty vocabulary would
    // make every assertion below vacuously true.
    assert.ok(vocabulary.length > 0, 'the signal fixture produced no domain vocabulary at all');
    assertNoLeak(vocabulary, schemaPropertyNames, itemsSourceStripped, 'signal fixture');
  });

  it("the run fixture's domain vocabulary appears nowhere in the schema or in items.js", () => {
    const { buildRunItem } = require(RUN_FIXTURE);
    const schema = loadSchema();
    const contractKeys = contractKeySetOf(schema);
    const schemaPropertyNames = collectSchemaPropertyNames(schema);
    const itemsSourceStripped = loadItemsSourceStripped();
    const vocabulary = domainVocabularyOf(buildRunItem(), contractKeys);
    assert.ok(vocabulary.length > 0, 'the run fixture produced no domain vocabulary at all');
    assertNoLeak(vocabulary, schemaPropertyNames, itemsSourceStripped, 'run fixture');
  });

  // The same check, applied to the two fixtures T-0509 added. They are the
  // interesting case for it: they carry the attention envelope, whose keys
  // server/items.js really does name, so what is left in their vocabulary is
  // their domain alone — and that is what must not have leaked.
  for (const [label, fixture, build] of [
    ['full-envelope fixture', FULL_ENVELOPE_FIXTURE, 'buildFullEnvelopeItem'],
    ['sparse-envelope fixture', SPARSE_ENVELOPE_FIXTURE, 'buildSparseEnvelopeItem'],
  ]) {
    it(`the ${label}'s domain vocabulary appears nowhere in the schema or in items.js`, () => {
      const schema = loadSchema();
      const contractKeys = contractKeySetOf(schema);
      const vocabulary = domainVocabularyOf(require(fixture)[build](), contractKeys);
      assert.ok(vocabulary.length > 0, `the ${label} produced no domain vocabulary at all`);
      // The envelope keys are the board's for the duration of the reading and
      // are excluded above; everything else the fixture carries is its own.
      for (const key of ATTENTION_CONTEXT_KEYS) {
        assert.ok(!vocabulary.includes(key), `${key} is an envelope key and should not be read as domain vocabulary`);
      }
      assertNoLeak(vocabulary, collectSchemaPropertyNames(schema), loadItemsSourceStripped(), label);
    });

    it(`fires when a term of the ${label} is planted in the schema or in items.js`, () => {
      const schema = loadSchema();
      const vocabulary = domainVocabularyOf(require(fixture)[build](), contractKeySetOf(schema));
      const [term] = vocabulary;
      const planted = JSON.parse(JSON.stringify(schema));
      planted.properties[term] = { type: 'string' };
      assert.throws(
        () => assertNoLeak([term], collectSchemaPropertyNames(planted), '', `${label} planted-schema probe`),
        /is a property name/
      );
      assert.throws(
        () => assertNoLeak([term], new Set(), `${loadItemsSourceStripped()}\nconst _leak = '${term}';\n`, `${label} planted-source probe`),
        /identifier or string literal/
      );
    });
  }

  it('fires when a domain term is planted as a property name in the schema', () => {
    const schema = loadSchema();
    const planted = JSON.parse(JSON.stringify(schema));
    planted.properties.recommendation = { type: 'string' };
    const plantedNames = collectSchemaPropertyNames(planted);
    assert.ok(plantedNames.has('recommendation'), 'planting a property did not reach collectSchemaPropertyNames()');
    assert.throws(
      () => assertNoLeak(['recommendation'], plantedNames, '', 'planted-schema probe'),
      /is a property name/,
      'assertNoLeak() did not fire on a term planted into the schema'
    );
    // Silent on the real, unplanted schema for the same term.
    const realNames = collectSchemaPropertyNames(schema);
    assert.doesNotThrow(() => assertNoLeak(['recommendation'], realNames, '', 'real-schema probe'));
  });

  it('fires when a domain term is planted as an identifier or string literal in items.js', () => {
    const real = loadItemsSourceStripped();
    assert.ok(!sourceContainsTerm('diff_ref', real), 'diff_ref is already present in items.js; pick another probe term');
    const planted = `${real}\nconst _leak_probe = 'diff_ref';\n`;
    assert.throws(
      () => assertNoLeak(['diff_ref'], new Set(), planted, 'planted-source probe'),
      /identifier or string literal/,
      'assertNoLeak() did not fire on a term planted into items.js'
    );
    assert.doesNotThrow(() => assertNoLeak(['diff_ref'], new Set(), real, 'real-source probe'));
  });

  it('does not fire on an ordinary English word that appears only in an items.js comment', () => {
    // "review" appears in server/items.js only in comment prose ("the review
    // record", "a review row"), never as an identifier or a string literal.
    // A check that scanned raw source text would flag it on any producer
    // that happened to use "review" as a field name — which the run fixture
    // above does, one level down, inside its own review object — a false
    // alarm this test proves does not happen.
    const raw = fs.readFileSync(ITEMS_JS_PATH, 'utf8');
    assert.match(raw, /\breview\b/, "this test's premise (a comment-only \"review\") no longer holds; revisit it");
    const stripped = loadItemsSourceStripped();
    assert.ok(
      !sourceContainsTerm('review', stripped),
      '"review" survives comment-stripping and would falsely flag a fixture using it as a field name'
    );
  });
});

describe('both fixtures go through the identical POST /api/item boundary (T-0487)', () => {
  it('accepts the signal fixture and reads it back intact', async () => {
    const { buildSignalItem, READING_COUNT } = require(SIGNAL_FIXTURE);
    const { server, backlog } = await setup();
    const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);
    const item = buildSignalItem();

    const { status, body } = await submitItem(server.baseUrl, item, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
    assert.strictEqual(status, 201, JSON.stringify(body));
    assert.strictEqual(body.producer, item.producer);
    assert.strictEqual(body.item_id, item.item_id);

    const stored = readItems(backlog).items;
    assert.strictEqual(stored.length, 1);
    assert.strictEqual(stored[0].statement, item.statement);
    assert.strictEqual(stored[0].raw.context.recommendation, item.context.recommendation);
    assert.strictEqual(stored[0].evidence.length, READING_COUNT);
  });

  it('accepts the run fixture and reads it back intact', async () => {
    const { buildRunItem } = require(RUN_FIXTURE);
    const { server, backlog } = await setup();
    const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);
    const item = buildRunItem();

    const { status, body } = await submitItem(server.baseUrl, item, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
    assert.strictEqual(status, 201, JSON.stringify(body));
    assert.strictEqual(body.producer, item.producer);
    assert.strictEqual(body.item_id, item.item_id);

    const stored = readItems(backlog).items;
    assert.strictEqual(stored.length, 1);
    assert.strictEqual(stored[0].statement, item.statement);
    assert.strictEqual(stored[0].raw.context.exit_code, item.context.exit_code);
    assert.strictEqual(stored[0].evidence.length, 2);
  });
});
