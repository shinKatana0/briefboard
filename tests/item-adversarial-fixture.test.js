'use strict';

// Track B, B-09 (T-0493): the adversarial acceptance pass's THIRD fixture.
//
// tests/item-neutrality.test.js (B-03, T-0487) proved domain-agnosticism on
// two fixtures. This card's job is to try to break that claim: submit a
// THIRD fixture, structurally unlike both existing ones on axes NEITHER of
// them uses (zero evidence, deeply nested context, a colon-and-non-ASCII
// item_id, a statement near the body cap — see
// tests/fixtures/item-fixture-edge.js for the detail), and require that it
// is accepted with NO change to server/item-schema.v1.json or
// server/items.js. If it needed a change, agnosticism would have been fitted
// to the two existing examples rather than actually proved.
//
// This file does not import tests/item-neutrality.test.js — requiring one
// node:test file from another re-registers its describe()/it() calls and
// runs everything in it twice. Its check functions (collectKeysDeep,
// collectSchemaPropertyNames, stripComments, domainVocabularyOf,
// contractKeySetOf, assertNoLeak) are also not exported: B-03's own header
// says that file OWNS the two original fixtures and the check, and this pass
// is expressly forbidden from editing what it did not write (WORKER.md,
// "OUT: fixing what you find"; the card's own scope note). So the functions
// below are a byte-for-byte copy of tests/item-neutrality.test.js's private
// helpers, not a reimplementation — copied rather than refactored-and-shared
// so that B-03's file, a closed card, stays untouched. If the two ever
// diverge, that divergence is itself a signal this pass would want to catch;
// the acceptance criterion this file exists to prove ("covered ... without
// that check being edited") is honoured by literally not touching that file.

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { DEFAULT_FETCH_TIMEOUT_MS } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { SCHEMA_FILE, readItems } = require('../server/items.js');
const { buildEdgeItem, MAX_BODY_BYTES } = require('./fixtures/item-fixture-edge.js');

const PRODUCER = path.join(__dirname, 'fixtures', 'item-producer.mjs');
const ITEMS_JS_PATH = path.join(__dirname, '..', 'server', 'items.js');

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

const activeServers = [];
const activeRoots = [];

function makeRoot() {
  const root = tempDir('briefboard-item-adversarial-');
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

// --- verbatim copy of tests/item-neutrality.test.js's private helpers -----

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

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

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

function sourceContainsTerm(term, strippedSource) {
  const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  return re.test(strippedSource);
}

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

function contractKeySetOf(schema) {
  const keys = new Set(Object.keys(schema.properties));
  for (const k of Object.keys(schema.$defs.evidence.properties)) keys.add(k);
  return keys;
}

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

// --- end verbatim copy -----------------------------------------------------

describe('a third, adversarial fixture proves domain agnosticism rather than assuming it (T-0493)', () => {
  it('the edge fixture is unlike both B-03 fixtures on the axes named in the refinement', () => {
    const item = buildEdgeItem();
    assert.deepStrictEqual(item.evidence, [], 'expected zero evidence entries');
    assert.ok(
      Object.hasOwn(item.context, 'region') &&
        Object.hasOwn(item.context.region, 'site') &&
        Object.hasOwn(item.context.region.site, 'rack') &&
        Object.hasOwn(item.context.region.site.rack, 'shelf') &&
        Object.hasOwn(item.context.region.site.rack.shelf, 'slot') &&
        Object.hasOwn(item.context.region.site.rack.shelf.slot, 'sensor'),
      'expected a six-level-deep nested context'
    );
    assert.ok(item.item_id.includes(':'), 'expected a colon in item_id');
    assert.ok(/[^\x00-\x7F]/.test(item.item_id), 'expected a non-ASCII character in item_id');
    const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    assert.ok(bytes < MAX_BODY_BYTES, `fixture (${bytes} bytes) must be under the cap (${MAX_BODY_BYTES})`);
    assert.ok(
      MAX_BODY_BYTES - bytes < 200,
      `fixture (${bytes} bytes) is not close to the cap (${MAX_BODY_BYTES}); margin is ${MAX_BODY_BYTES - bytes}`
    );
  });

  it("the edge fixture's domain vocabulary appears nowhere in the schema or in items.js — B-03's check, unedited", () => {
    const schema = loadSchema();
    const contractKeys = contractKeySetOf(schema);
    const schemaPropertyNames = collectSchemaPropertyNames(schema);
    const itemsSourceStripped = loadItemsSourceStripped();
    const vocabulary = domainVocabularyOf(buildEdgeItem(), contractKeys);
    assert.ok(vocabulary.length > 0, 'the edge fixture produced no domain vocabulary at all');
    assertNoLeak(vocabulary, schemaPropertyNames, itemsSourceStripped, 'edge fixture');
  });

  it('is accepted through the real POST /api/item boundary with no schema or boundary change, and reads back intact', async () => {
    const { server, backlog } = await setup();
    const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);
    const item = buildEdgeItem();

    const { status, body } = await submitItem(server.baseUrl, item, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
    assert.strictEqual(status, 201, JSON.stringify(body));
    assert.strictEqual(body.producer, item.producer);
    assert.strictEqual(body.item_id, item.item_id, 'item_id (colon + non-ASCII) must round-trip exactly');
    assert.deepStrictEqual(body.evidence, [], 'zero evidence entries must round-trip as zero, not omitted or defaulted');

    const stored = readItems(backlog).items;
    assert.strictEqual(stored.length, 1);
    assert.strictEqual(stored[0].item_id, item.item_id);
    assert.strictEqual(stored[0].statement, item.statement);
    assert.strictEqual(stored[0].evidence.length, 0);
    assert.deepStrictEqual(
      stored[0].raw.context,
      item.context,
      'the six-level-deep nested context must round-trip verbatim, unflattened and unmodified'
    );
    assert.strictEqual(stored[0].current, true);
  });
});
