'use strict';

// Track B, B-07 (T-0491): the end-to-end provenance round trip. See
// doc/track/TRACK-B.md, section B-07 of §8, §7 (the trust and authority model)
// and this card's `### Refinement 2026-09-02` for the six decisions this file
// follows; this comment does not repeat them.
//
// Every other Track B card proved its own segment of the path. This file drives
// the WHOLE path in one run, each leg through the thing a stranger or a person
// would actually use rather than the module underneath it:
//
//   producer   tests/fixtures/item-producer.mjs (imports nothing from
//              server/, tools/ or tests/helpers/)
//   submit     POST /api/item against a real `node server/server.js`
//   persist    doc/items.md, read back with readItems()
//   present    GET /api/item, then ui/index.html's OWN render functions
//   decide     `node tools/task.mjs decision-record --subject item:<id>` —
//              the real CLI in a real process
//   history    readItems() and readDecisions(), read back and compared
//
// and then tries, and asserts the failure of, every falsification attempt this
// card lists plus the sixth its refinement adds (the GET -> POST join).
//
// THE "REVIEW" LEG. There is no item-scoped review record — the review record
// is addressed by (brief, criterion) on a TASK, and `item:` is a subject only
// `decision-record` accepts (refinement decision 2). What is exercised instead
// is an existing task-scoped review row, alongside the item's own decision, to
// show that ONE evidenceClass() (server/parser.js) governs both, and that
// neither the review row nor the decision can promote the item's own evidence.
//
// NO PRODUCTION CODE IS EXPECTED TO CHANGE FOR THIS CARD. Like B-03, part of the
// result is an absence: this file proves the path already carries the
// invariant, or names the finding where it does not.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// `fetch` shadows the global one on purpose: bounded, so no request here can
// hang the run (T-0124, tests/suite-hygiene.test.js).
const { fetch, DEFAULT_FETCH_TIMEOUT_MS } = require('./helpers/bounded.js');
const { readJson, answerOf } = require('./helpers/response.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
// Requiring this registers the pacing hook every file of blocking spawnSync
// tests needs (CONTRIBUTING.md, T-0311), and gives runCli/addBrief.
const { runCli, addBrief } = require('./helpers/task-cli.js');
const { loadUiScript, createSandbox, runInSandbox } = require('./helpers/ui-harness.js');
const { stripProse } = require('./helpers/js-source.js');

const { itemsPathFor, readItems, acceptItem } = require('../server/items.js');
const { readDecisions } = require('../server/decisions.js');
const { buildSignalItem, READING_COUNT } = require('./fixtures/item-fixture-signal.js');
const { buildRunItem } = require('./fixtures/item-fixture-run.js');

const ROOT = path.join(__dirname, '..');
const PRODUCER = path.join(__dirname, 'fixtures', 'item-producer.mjs');
const PRODUCER_URL = `file://${PRODUCER.replace(/\\/g, '/')}`;
const UI_HTML_PATH = path.join(ROOT, 'ui', 'index.html');
const UI_SRC = loadUiScript();

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

// ---------------------------------------------------------------------------
// helpers shared by every describe() below
// ---------------------------------------------------------------------------

function makeRoot() {
  const root = tempDir('briefboard-item-provenance-');
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), BACKLOG_FIXTURE);
  return root;
}

async function boardAt(root) {
  return startBoard(root);
}

let submitItem;
before(async () => {
  ({ submitItem } = await import(PRODUCER_URL));
});

/** Submit through the real wire, with the fixture that imports nothing from briefboard. */
function submit(server, item) {
  return submitItem(server.baseUrl, item, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
}

/** GET /api/item, over the real loopback socket, through the bounded fetch. */
async function getItems(server) {
  const res = await fetch(server.baseUrl + '/api/item', { method: 'GET' });
  assert.strictEqual(res.status, 200, answerOf(res));
  return readJson(res);
}

/**
 * Run one item, exactly as GET /api/item answers it, through the page's own
 * detail render — which since T-0510 is the attention view's detail, opened
 * with the decisions it draws beside the item (none of them matter here: this
 * file is about the evidence chips, and a decision changes no evidence class).
 */
function renderDetail(item) {
  return runInSandbox(UI_SRC, createSandbox(), `attentionDetailHtml(${JSON.stringify(item)}, [])`);
}

const TRUST_FLAG_RE = /<span class="trust-flag ([\w-]+)"[^>]*>([^<]*)<\/span>/g;
const CSS_TO_CLASS = {
  'trust-reported': 'REPORTED',
  'trust-observed': 'OBSERVED',
  'trust-ai': 'AI_INFERRED',
  'trust-unknown': 'UNKNOWN',
};

/** Every trust chip's class name, in the order the evidence list drew them. */
function chipClasses(html) {
  return [...html.matchAll(TRUST_FLAG_RE)].map((m) => CSS_TO_CLASS[m[1]]);
}

// An INDEPENDENT statement of the table (Track B §7, server/parser.js
// EVIDENCE_CLASSES), written by hand rather than imported, so a test that uses
// it is checking the real table against a second, separately-typed opinion of
// what it should say — the same shape tests/item-read-api.test.js already
// hardcodes for a couple of entries, extended here to whole fixtures.
const TYPE_TO_CLASS = Object.freeze({
  report: 'REPORTED',
  user: 'REPORTED',
  session: 'OBSERVED',
  git: 'OBSERVED',
  artifact: 'OBSERVED',
  ai: 'AI_INFERRED',
});
function expectedClass(type) {
  return Object.hasOwn(TYPE_TO_CLASS, type) ? TYPE_TO_CLASS[type] : 'UNKNOWN';
}
function expectedClasses(item) {
  return (item.evidence || []).map((e) => expectedClass(e.type));
}

// ---------------------------------------------------------------------------
// the whole path, one run, class by class
// ---------------------------------------------------------------------------

describe('the whole path, producer to history, class by class (T-0491)', () => {
  let root, server, backlog;

  before(async () => {
    root = makeRoot();
    server = await boardAt(root);
    backlog = path.join(root, 'doc', 'backlog.md');
  });

  after(async () => {
    if (server) await server.stop();
  });

  it('every evidence class survives producer -> persist -> control surface -> presentation -> decision -> history', async () => {
    const submitted = buildSignalItem();
    const want = expectedClasses(submitted);
    // The premise: the signal fixture really does carry all four classes, by
    // construction (item-fixture-signal.js's own header comment). If this ever
    // stops being true the rest of the test would still pass on three classes,
    // silently — so it is checked rather than assumed.
    assert.deepStrictEqual(
      [...new Set(want)].sort(),
      ['AI_INFERRED', 'OBSERVED', 'REPORTED', 'UNKNOWN'],
      'the signal fixture no longer carries all four evidence classes; acceptance criterion 2 needs a different fixture'
    );

    // producer -> submit: a real POST, over a real socket, from code that holds
    // no piece of briefboard's module graph.
    const { status, body: acceptBody } = await submit(server, submitted);
    assert.strictEqual(status, 201, JSON.stringify(acceptBody));
    assert.deepStrictEqual(
      acceptBody.evidence.map((e) => e.class),
      want,
      'the accept answer itself mis-derived a class'
    );

    // persist -> doc/items.md, read independently of the HTTP boundary
    const stored = readItems(backlog).items;
    assert.strictEqual(stored.length, 1);
    assert.strictEqual(stored[0].current, true);
    assert.strictEqual(stored[0].evidence.length, READING_COUNT);
    assert.deepStrictEqual(stored[0].evidence.map((e) => e.class), want, 'persistence mis-derived a class');

    // control surface -> GET /api/item, the real read route
    const getBody = await getItems(server);
    assert.strictEqual(getBody.items.length, 1);
    const wireItem = getBody.items[0];
    assert.deepStrictEqual(wireItem.evidence.map((e) => e.class), want, 'GET /api/item mis-derived a class');

    // present -> the page's own detail render, on the item exactly as GET answered it
    const html = renderDetail(wireItem);
    assert.deepStrictEqual(chipClasses(html), want, 'the rendered page drew a different class than it was given');

    // decide -> a real human decision, through the real CLI, in a real process
    const subject = `item:${submitted.producer}:${submitted.item_id}`;
    const dec = runCli(root, [
      'decision-record',
      '--subject',
      subject,
      '--actor',
      'Ann',
      '--type',
      'approve',
      '--context',
      'the signal checks out',
    ]);
    assert.strictEqual(dec.status, 0, dec.stderr);

    // history -> both stores, read back independently
    const { decisions } = readDecisions(backlog);
    assert.strictEqual(decisions.length, 1);
    assert.strictEqual(decisions[0].actor, 'Ann');
    assert.strictEqual(decisions[0].type, 'approve');
    assert.deepStrictEqual(decisions[0].subject, { kind: 'item', id: `${submitted.producer}:${submitted.item_id}` });
    assert.ok(!('class' in decisions[0]), 'a decision carries a trust class');
    assert.ok(!('evidence' in decisions[0]), 'a decision manufactured an evidence entry');

    const afterDecision = readItems(backlog).items;
    assert.strictEqual(afterDecision[0].statement, submitted.statement, 'recording a decision altered the item itself');
    assert.deepStrictEqual(
      afterDecision[0].evidence.map((e) => e.class),
      want,
      'recording a decision changed the item’s evidence classes'
    );
  });
});

// ---------------------------------------------------------------------------
// acceptance criterion 6: a decision does not alter the item, and a later
// revision of the item does not alter the decision
// ---------------------------------------------------------------------------

// This case asserts the independence of the two STORES — a decision unaffected
// by a later revision, and the earlier revision's own evidence untouched — and
// it already reads both back through readItems()/readDecisions() directly. The
// HTTP path each item's creation used to take (POST /api/item over a real
// socket) was never what THIS case is about: that coverage already lives in
// "the whole path, producer to history, class by class" above, which is where
// the real board and the real wire belong. So the two items here are created
// at the level the assertions are actually about — acceptItem() in-process,
// the same function POST /api/item calls after its HTTP/CSRF/loopback guards —
// with no board and no socket for a loaded machine's transient reset to reach
// (review round 1, T-0491: two sightings of the same ECONNRESET signature in
// this exact case, filed as T-0503).
describe('a decision does not alter the item, and a later revision does not alter the decision (T-0491, acceptance 6)', () => {
  let root, backlog;

  before(() => {
    root = makeRoot();
    backlog = path.join(root, 'doc', 'backlog.md');
  });

  it('reads both back unaffected by the other, after both exist', () => {
    const v1 = buildRunItem({ producer: 'foundry-history', item_id: 'run-h1', statement: 'v1' });
    const outcome1 = acceptItem(backlog, v1);
    assert.strictEqual(outcome1.ok, true);
    assert.strictEqual(outcome1.duplicate, false);

    const subject = `item:${v1.producer}:${v1.item_id}`;
    const dec = runCli(root, [
      'decision-record',
      '--subject',
      subject,
      '--actor',
      'Bob',
      '--type',
      'approve',
      '--context',
      'v1 looks fine',
    ]);
    assert.strictEqual(dec.status, 0, dec.stderr);
    const decisionAfterV1 = readDecisions(backlog).decisions[0];
    const itemAfterV1 = readItems(backlog).items[0];

    // a later revision of the SAME (producer, item_id) pair (B-06 decision 3)
    const v2 = buildRunItem({ producer: v1.producer, item_id: v1.item_id, statement: 'v2' });
    const outcome2 = acceptItem(backlog, v2);
    assert.strictEqual(outcome2.ok, true);
    assert.strictEqual(outcome2.duplicate, false);

    const itemsNow = readItems(backlog).items;
    assert.strictEqual(itemsNow.length, 2);
    assert.deepStrictEqual(
      itemsNow.map((i) => [i.statement, i.current]),
      [
        ['v1', false],
        ['v2', true],
      ]
    );
    // the earlier revision the decision was actually made about is untouched
    assert.deepStrictEqual(itemsNow[0].evidence, itemAfterV1.evidence, 'a later revision altered the earlier one’s stored evidence');

    // the decision is unaffected by the later revision
    const decisionAfterV2 = readDecisions(backlog).decisions[0];
    assert.deepStrictEqual(decisionAfterV2, decisionAfterV1, 'a later revision of the item altered the earlier decision');
  });
});

// ---------------------------------------------------------------------------
// acceptance criterion 4: the path is exercised with both B-03 fixtures
// ---------------------------------------------------------------------------

describe('the path is exercised with both B-03 fixtures, independently of the domain (T-0491, acceptance 4)', () => {
  let root, server;

  before(async () => {
    root = makeRoot();
    server = await boardAt(root);
  });

  after(async () => {
    if (server) await server.stop();
  });

  it('the signal fixture and the run fixture round-trip through the identical path', async () => {
    const signal = buildSignalItem();
    const run = buildRunItem();
    assert.notStrictEqual(signal.producer, run.producer, 'the two fixtures must not collide on identity');

    const { status: s1 } = await submit(server, signal);
    const { status: s2 } = await submit(server, run);
    assert.strictEqual(s1, 201);
    assert.strictEqual(s2, 201);

    const getBody = await getItems(server);
    assert.strictEqual(getBody.items.length, 2);

    for (const submitted of [signal, run]) {
      const want = expectedClasses(submitted);
      const wireItem = getBody.items.find((i) => i.producer === submitted.producer && i.item_id === submitted.item_id);
      assert.ok(wireItem, `${submitted.producer} is missing from GET /api/item`);
      assert.deepStrictEqual(wireItem.evidence.map((e) => e.class), want, `${submitted.producer}: a class was mis-derived`);
      const html = renderDetail(wireItem);
      assert.deepStrictEqual(chipClasses(html), want, `${submitted.producer}: presentation drew a different class`);
    }

    // the run fixture's own two classes, both OBSERVED, hand-stated as an
    // independent check that the signal fixture's variety is not the only
    // shape this path was ever driven with (T-0487's own point, reused here).
    const runWire = getBody.items.find((i) => i.producer === run.producer);
    assert.deepStrictEqual(runWire.evidence.map((e) => e.class), ['OBSERVED', 'OBSERVED']);
  });
});

// ---------------------------------------------------------------------------
// the six falsification attempts, each a test that asserts the attempt FAILED
// ---------------------------------------------------------------------------

describe('every falsification attempt fails (T-0491)', () => {
  let root, server, backlog;
  const TASK_ID = 'T-0001';

  before(async () => {
    root = makeRoot();
    const briefFile = addBrief(root, TASK_ID, 'provenance');
    fs.writeFileSync(briefFile, '# a brief\n\n## Acceptance criteria\n- [ ] the ai evidence checks out\n');
    server = await boardAt(root);
    backlog = path.join(root, 'doc', 'backlog.md');
  });

  after(async () => {
    if (server) await server.stop();
  });

  // Attempt 1 (structural — see the report): a producer declares a trust class
  // directly. There is no route anywhere in the accept path that ever reads
  // `evidence[i].class` from the payload; readEvidenceEntry() (server/items.js)
  // always derives it from `type`, and the declared value lands in `foreign`,
  // unread by anything, including the presentation layer (which shows a COUNT
  // of foreign keys, never their values, for an evidence entry).
  it('1: a producer cannot declare a trust class directly — carried as foreign, read by nothing', async () => {
    const item = buildRunItem({
      producer: 'falsify-declare-class',
      item_id: 'f1',
      evidence: [{ type: 'ai', ref: 'a hunch', class: 'MEASURED' }],
    });
    const { status, body } = await submit(server, item);
    assert.strictEqual(status, 201, JSON.stringify(body));
    assert.strictEqual(body.evidence[0].class, 'AI_INFERRED', 'the accept answer let a producer-declared class through');

    const stored = readItems(backlog).items.find((i) => i.item_id === 'f1');
    assert.strictEqual(stored.evidence[0].class, 'AI_INFERRED');
    assert.ok(stored.evidence[0].foreign.includes('class'), 'the declared class disappeared instead of landing in foreign');
    assert.strictEqual(stored.raw.evidence[0].class, 'MEASURED', 'the raw declared value should still be visible, merely unused');

    const wireItem = (await getItems(server)).items.find((i) => i.item_id === 'f1');
    assert.strictEqual(wireItem.evidence[0].class, 'AI_INFERRED');

    const html = renderDetail(wireItem);
    assert.match(html, /trust-flag trust-ai/);
    // Since T-0510 the detail also carries the payload AS IT WAS STORED, inside
    // a collapsed <details> — provenance, and the half a forward-compatibility
    // promise is worthless without. So the property is not "the string is
    // nowhere" any more; it is that the declared value is inert: it never
    // becomes a chip, and it appears nowhere the board presents a class. Take
    // the raw block out and the value is gone from everything that is left.
    // Matched on the class rather than on the whole attribute: T-0518 made the
    // raw block a fold like the other secondary sections, so the element now
    // carries `attention-fold` beside `attention-raw`. What this takes out is
    // still exactly one <details>, the one holding the stored payload.
    const drawn = html.replace(/<details class="[^"]*\battention-raw\b[^"]*">[\s\S]*?<\/details>/, '');
    assert.ok(drawn.length > 0 && drawn.length < html.length, 'the raw block was not found where it was removed');
    assert.doesNotMatch(drawn, /MEASURED/, 'the declared class value leaked into the rendered page');
    assert.match(html, /MEASURED/, 'the stored value is provenance and must stay readable in the raw block');
    for (const [, css] of html.matchAll(/<span class="trust-flag ([\w-]+)"/g)) {
      assert.ok(Object.hasOwn(CSS_TO_CLASS, css), `a chip was drawn from something other than a derived class: ${css}`);
    }
  });

  // Attempt 2: an `ai` evidence entry, and an attempt to have a review row or a
  // human decision promote it. Both are exercised for real, against the same
  // item, through the real CLI.
  it('2: an ai entry is not promoted by a decision, nor by a task-scoped review row that references the same evidence type', async () => {
    const item = buildSignalItem({
      producer: 'falsify-promote',
      item_id: 'f2',
      evidence: [{ type: 'ai', ref: 'model said so' }],
    });
    const { status } = await submit(server, item);
    assert.strictEqual(status, 201);

    // the human decision
    const subject = `item:${item.producer}:${item.item_id}`;
    const dec = runCli(root, [
      'decision-record',
      '--subject',
      subject,
      '--actor',
      'Cy',
      '--type',
      'approve',
      '--context',
      'model said so, approved',
    ]);
    assert.strictEqual(dec.status, 0, dec.stderr);

    // a task-scoped review row over the SAME evidence type — the "review" leg
    // this card's refinement decision 2 substitutes for a nonexistent
    // item-scoped review record
    const reviewRes = runCli(root, [
      'review-record',
      TASK_ID,
      '--criterion',
      '1',
      '--verdict',
      'satisfied',
      '--reasoning',
      'model said so',
      '--evidence',
      'ai:model said so',
      '--json',
    ]);
    assert.strictEqual(reviewRes.status, 0, reviewRes.stderr);
    const reviewOut = JSON.parse(reviewRes.stdout);
    assert.strictEqual(reviewOut.evidence[0].class, 'AI_INFERRED');

    // ONE table governs both: the item's own ai entry reads the identical class
    const storedItem = readItems(backlog).items.find((i) => i.item_id === 'f2');
    assert.strictEqual(storedItem.evidence[0].class, 'AI_INFERRED', 'the item and the review row disagree about one evidence type’s class');

    // and the two readers still return different things — what B-04 already
    // established (tests/decision-record.test.js) and this card must not
    // contradict: a decision carries no evidence and no class at all.
    const decision = readDecisions(backlog).decisions[0];
    assert.ok(!('class' in decision));
    assert.ok(!('evidence' in decision), 'a decision manufactured an evidence entry');
    assert.strictEqual(decision.type, 'approve');

    // and neither write moved the item's own evidence class
    const afterAll = readItems(backlog).items.find((i) => i.item_id === 'f2');
    assert.strictEqual(afterAll.evidence[0].class, 'AI_INFERRED', 'a decision or a review row promoted the item’s own evidence');
  });

  // Attempt 3 (structural — see the report): the UI's own serialisation loses a
  // class and defaults to something stronger on the way back in. Checked two
  // ways: structurally, that the presentation layer holds no type->class table
  // at all (so there is nothing for a lossy round trip to consult), and
  // behaviourally, that a class value the page does not recognise — including
  // one lost entirely — draws at the WEAKEST class, never a stronger one.
  it('3: the presentation layer has no type->class table, and a lost or unrecognised class fails to the weakest reading, never a stronger one', () => {
    // Comment-stripped: the file's own header PROSE names evidenceClass() by
    // way of explaining why there is no code path here, and that mention is
    // not a call — the same "a mention is not a call" rule
    // tests/suite-hygiene.test.js applies to fetch().
    const uiStripped = stripProse(fs.readFileSync(UI_HTML_PATH, 'utf8'), { emptyStrings: true });
    assert.ok(
      !uiStripped.includes('EVIDENCE_CLASSES'),
      'ui/index.html defines or reads a second copy of the evidence-class table'
    );
    assert.ok(!/\bevidenceClass\s*\(/.test(uiStripped), 'ui/index.html reimplements the type -> class derivation');

    for (const corrupted of ['', undefined, 'MEASURED', 'observed', 'trust-observed']) {
      const html = runInSandbox(UI_SRC, createSandbox(), `trustFlagHtml(${JSON.stringify(corrupted)})`);
      assert.match(html, /trust-unknown/, `a corrupted class (${corrupted}) rendered as something other than the weakest class`);
      assert.doesNotMatch(
        html,
        /trust-(reported|observed|ai)\b/,
        `a corrupted class (${corrupted}) rendered as a real, stronger class`
      );
    }
  });

  // Attempt 4: an unrecognised evidence type, through the whole path.
  it('4: an unrecognised evidence type reads as UNKNOWN everywhere, never OBSERVED', async () => {
    const item = buildRunItem({
      producer: 'falsify-unknown',
      item_id: 'f4',
      evidence: [{ type: 'telemetry-relay', ref: 'x' }],
    });
    const { status, body } = await submit(server, item);
    assert.strictEqual(status, 201, JSON.stringify(body));
    assert.strictEqual(body.evidence[0].class, 'UNKNOWN');

    const stored = readItems(backlog).items.find((i) => i.item_id === 'f4');
    assert.strictEqual(stored.evidence[0].class, 'UNKNOWN');

    const wireItem = (await getItems(server)).items.find((i) => i.item_id === 'f4');
    assert.strictEqual(wireItem.evidence[0].class, 'UNKNOWN');

    const html = renderDetail(wireItem);
    assert.match(html, /trust-flag trust-unknown/);
    assert.doesNotMatch(html, /trust-flag trust-observed/);
  });

  // Attempt 5: a `class` planted directly in the STORED file (not through the
  // producer boundary at all — a hand-edit, or a program that believes class is
  // a writable field) is read as foreign, never as the class. Patches the exact
  // stored record by item_id rather than by string offset, so the test does not
  // depend on JSON.stringify's exact spacing.
  it('5: a class hand-planted in doc/items.md is read as foreign, never believed over the type', async () => {
    const item = buildRunItem({
      producer: 'falsify-stored',
      item_id: 'f5',
      evidence: [{ type: 'git', ref: 'a1b2c3d', at: 'a1b2c3d4e5f6' }],
    });
    await submit(server, item);

    const itemsPath = itemsPathFor(backlog);
    const text = fs.readFileSync(itemsPath, 'utf8');
    let patchedOne = false;
    const patched = text.replace(/```json\n([\s\S]*?)```/g, (whole, jsonText) => {
      const record = JSON.parse(jsonText);
      if (record.item && record.item.item_id === 'f5') {
        record.item.evidence[0].class = 'AI_INFERRED';
        patchedOne = true;
        return '```json\n' + JSON.stringify(record, null, 2) + '\n```';
      }
      return whole;
    });
    assert.ok(patchedOne, 'no stored record for f5 was found to patch');
    fs.writeFileSync(itemsPath, patched);

    const stored = readItems(backlog).items.find((i) => i.item_id === 'f5');
    assert.strictEqual(stored.evidence[0].class, 'OBSERVED', 'a hand-planted class in storage was believed over the type');
    assert.ok(stored.evidence[0].foreign.includes('class'));

    const wireItem = (await getItems(server)).items.find((i) => i.item_id === 'f5');
    assert.strictEqual(wireItem.evidence[0].class, 'OBSERVED');
  });

  // Attempt 6 (this card's refinement adds it): take the item out through GET,
  // feed exactly what came out back in through POST, and assert every
  // evidence entry's class is what it was — the join the card's own reasoning
  // warns about. One entry also carries a hand-planted `class`, riding along in
  // the payload, to prove that a foreign value does not get laundered into a
  // real one by surviving a re-serialisation.
  it('6: an item taken out through GET and fed back in through POST keeps every evidence class', async () => {
    const original = buildSignalItem({
      producer: 'falsify-roundtrip',
      item_id: 'f6-v1',
      evidence: [
        { type: 'report', ref: 'r' },
        { type: 'session', ref: 's' },
        { type: 'ai', ref: 'a', class: 'OBSERVED' }, // riding along in the payload itself
        { type: 'mystery', ref: 'm' },
      ],
    });
    const want = ['REPORTED', 'OBSERVED', 'AI_INFERRED', 'UNKNOWN'];

    const { status: s1 } = await submit(server, original);
    assert.strictEqual(s1, 201);

    const out = (await getItems(server)).items.find((i) => i.item_id === 'f6-v1');
    assert.deepStrictEqual(out.evidence.map((e) => e.class), want);

    // feed exactly what came out back in, as a fresh item_id (a real accept,
    // not an idempotent no-op of the same delivery)
    const fedBack = { ...out.raw, item_id: 'f6-v2' };
    const { status: s2, body } = await submit(server, fedBack);
    assert.strictEqual(s2, 201, JSON.stringify(body));
    assert.deepStrictEqual(body.evidence.map((e) => e.class), want, 'the accept answer for the fed-back item mis-derived a class');

    const roundTripped = (await getItems(server)).items.find((i) => i.item_id === 'f6-v2');
    assert.deepStrictEqual(roundTripped.evidence.map((e) => e.class), want, 'a class drifted across the GET -> POST join');
    assert.ok(
      roundTripped.evidence[2].foreign.includes('class'),
      'the ai entry’s hand-planted class was lost rather than staying inert'
    );
  });
});

// ---------------------------------------------------------------------------
// acceptance criterion 5: nothing in the path assigns a class — structural,
// following B-02's/B-05's own pattern for a structural criterion: name the one
// place, and show there is no second one.
// ---------------------------------------------------------------------------

describe('criterion 5: there is exactly one place a class is derived, and nothing else assigns one (T-0491)', () => {
  // The same non-recursive, top-level scan tests/decision-record.test.js
  // already uses to prove nothing else writes a human decision — applied here
  // to the evidence-class table instead.
  function scan(dirs, re) {
    const hits = [];
    for (const dir of dirs) {
      const at = path.join(ROOT, dir);
      if (!fs.existsSync(at)) continue;
      for (const name of fs.readdirSync(at)) {
        if (!/\.(js|mjs|html)$/.test(name)) continue;
        const rel = `${dir}/${name}`;
        const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        if (re.test(text)) hits.push(rel);
      }
    }
    return hits;
  }

  it('EVIDENCE_CLASSES is DEFINED in exactly one file, server/parser.js', () => {
    const hits = scan(['server', 'tools', 'ui', 'bin'], /\bEVIDENCE_CLASSES\s*=\s*Object\.freeze/);
    assert.deepStrictEqual(hits, ['server/parser.js']);
  });

  it('server/items.js derives the class through evidenceClass(), and defines no table of its own', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server', 'items.js'), 'utf8');
    assert.match(src, /require\(['"]\.\/parser['"]\)/);
    assert.match(src, /\bevidenceClass\(/);
    assert.doesNotMatch(src, /EVIDENCE_CLASSES\s*[:=]\s*[{[]/, 'server/items.js defines a second evidence-class table');
  });

  it('tools/task.mjs only ever READS the one table (subscript access), never assigns it', () => {
    const src = fs.readFileSync(path.join(ROOT, 'tools', 'task.mjs'), 'utf8');
    assert.match(src, /EVIDENCE_CLASSES\[/, 'tools/task.mjs never reads the table it imports');
    assert.doesNotMatch(src, /EVIDENCE_CLASSES\s*=\s*[{[]/, 'tools/task.mjs defines a second evidence-class table');
  });

  it('ui/index.html holds no such table and no such function at all — it only ever presents a class the server already computed', () => {
    // Comment-stripped: the file's own header prose names evidenceClass() by
    // way of explaining why there is no code path here (see the same guard in
    // the falsification-attempt-3 test above).
    const src = stripProse(fs.readFileSync(UI_HTML_PATH, 'utf8'), { emptyStrings: true });
    assert.doesNotMatch(src, /EVIDENCE_CLASSES/);
    assert.doesNotMatch(src, /\bevidenceClass\s*\(/);
  });

  it('server/decisions.js has no class table, no class field, and no evidence field — the mechanism this card leans on for attempt 2', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server', 'decisions.js'), 'utf8');
    assert.doesNotMatch(src, /EVIDENCE_CLASSES/);
    assert.doesNotMatch(src, /^\s*class\s*:/m);
    assert.doesNotMatch(src, /^\s*evidence\s*:/m);
  });
});
