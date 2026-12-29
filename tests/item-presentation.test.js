'use strict';

// Track B, B-05 (T-0489), carried forward to the attention inbox (T-0510):
// everything that is true of `ui/index.html`'s item-rendering functions and of
// the hostile-payload house standard. See doc/track/TRACK-B.md, §8 B-05
// (including its Correction 2026-09-02) for the six decisions this file
// follows; this comment does not repeat them.
//
// WHAT T-0510 CHANGED HERE. The read-only ITEMS modal is gone and its three
// entry points with it (itemSummaryHtml / itemsListHtml / itemDetailHtml). The
// same properties are now asserted about the functions that replaced them —
// attentionCardHtml, attentionDetailHtml and attentionViewHtml — because the
// property was never about those names: it is about the presentation of an
// external item, whatever draws it. Nothing here was weakened to let the new
// surface pass; two properties were added (the client holds no category→group
// table, and the two attention fixtures reach the same code paths).
//
// TWO PROOFS, NOT ONE, PER THE CORRECTION. This file carries the ALWAYS-ON
// proof — the escaping scan (tests/ui-xss.test.js, unchanged by this file) plus
// the render test below, which must pass on every platform with no skip. The
// GENUINE BROWSER proof is a separate file, tests/item-browser.test.js, built
// on tools/screenshot.mjs's findBrowser() and skipped, with a reason, where no
// browser is found. Reporting this file's result as the browser proof would be
// exactly the trust failure Track B exists to prevent.
//
// WHAT THIS FILE OWNS: tests/item-presentation.test.js only. server/items.js,
// server/parser.js, server/server.js and ui/index.html are read here, and
// ui/index.html is also read as a live template through the vm sandbox
// (tests/helpers/ui-harness.js) — never written.
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { stripProse } = require('./helpers/js-source.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const {
  loadUiScript,
  createSandbox,
  runInSandbox,
  recordInnerHtml,
} = require('./helpers/ui-harness.js');
const {
  SCHEMA_FILE,
  SCHEMA_VERSION,
  ATTENTION_CONTEXT_KEYS,
  ATTENTION_GROUPS,
  acceptItem,
  readItems,
} = require('../server/items.js');
const { buildSignalItem } = require('./fixtures/item-fixture-signal.js');
const { buildRunItem } = require('./fixtures/item-fixture-run.js');
const { buildFullEnvelopeItem } = require('./fixtures/attention-fixture-market.js');
const { buildSparseEnvelopeItem } = require('./fixtures/attention-fixture-project.js');

const UI_SRC = loadUiScript();

// ---------------------------------------------------------------------------
// helpers shared by every describe() below
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Every object key appearing anywhere in `value`, at any depth (item-neutrality.test.js's own helper, restated: it has no exports to share). */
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

function loadSchema() {
  return JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8'));
}

/** The contract's own vocabulary: the item schema's top-level properties plus the evidence entry's. */
function contractKeySetOf(schema) {
  const keys = new Set(Object.keys(schema.properties));
  for (const k of Object.keys(schema.$defs.evidence.properties)) keys.add(k);
  return keys;
}

/**
 * A fixture's own vocabulary: every key it carries that is neither the
 * contract's nor the attention convention's.
 *
 * The envelope keys are subtracted for the reason item-neutrality.test.js
 * subtracts them: a key briefboard reads by convention is the board's word for
 * the duration of that reading (server/items.js, ATTENTION_CONTEXT_KEYS), and
 * a check that did not subtract them would report the convention itself as a
 * domain leak.
 */
function domainVocabularyOf(fixturePayload, contractKeys) {
  return [...collectKeysDeep(fixturePayload)].filter(
    (k) => !contractKeys.has(k) && !ATTENTION_CONTEXT_KEYS.includes(k)
  );
}

function sourceContainsTerm(term, strippedSource) {
  const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  return re.test(strippedSource);
}

// The item-presentation section of ui/index.html, isolated from the rest of
// the client script by its own start/end banner comments — so a domain word
// that happens to occur in unrelated board/task code (which this scan is not
// about) cannot fail this check, and a change that moves the section without
// updating its banners fails loudly rather than silently scanning nothing.
const SECTION_START = '// ---------- external items (T-0489, B-05) ----------';
const SECTION_END = '// ---------- create a task from the board (T-0074) ----------';

function itemPresentationSource() {
  const start = UI_SRC.indexOf(SECTION_START);
  const end = UI_SRC.indexOf(SECTION_END);
  assert.ok(start !== -1 && end !== -1 && end > start, 'the item-presentation section banners moved or were removed');
  return UI_SRC.slice(start, end);
}

/**
 * Items exactly as GET /api/item answers them, built by putting the payloads
 * through the REAL store (acceptItem) and reading them back with the REAL
 * reader (readItems). The attention envelope, the derived group, `current` and
 * the subject id are then the server's own rather than a shape this file made
 * up — the same "derive it the one real way" rule item-api.test.js follows.
 *
 * Submitting one payload twice is how a superseded revision is made, because
 * that is the only way one exists.
 */
function wireItems(payloads) {
  const root = tempDir('briefboard-item-presentation-');
  try {
    fs.mkdirSync(path.join(root, 'doc'), { recursive: true });
    const backlog = path.join(root, 'doc', 'backlog.md');
    fs.writeFileSync(backlog, '# Backlog\n\n');
    for (const payload of payloads) acceptItem(backlog, payload);
    return readItems(backlog).items;
  } finally {
    removeOrReport(root);
  }
}

function wireItem(payload) {
  return wireItems([payload])[0];
}

/**
 * The first of two revisions of one payload: kept, and not current. The second
 * submission carries one extra field for the sole purpose of differing — an
 * identical payload is answered as a duplicate and appends nothing, which is
 * the store's own rule (acceptItem) and not something to work around. What
 * comes back is the FIRST record, holding the payload exactly as passed in.
 */
function supersededWireItem(payload) {
  const items = wireItems([payload, { ...payload, superseding_revision: true }]);
  assert.strictEqual(items.length, 2, 'the second submission appended no revision');
  assert.strictEqual(items[0].current, false, 'the first revision should have been superseded by the second');
  return items[0];
}

function inClient(code) {
  return runInSandbox(UI_SRC, createSandbox(), code);
}

function detailOf(item, decisions = []) {
  return inClient(`attentionDetailHtml(${JSON.stringify(item)}, ${JSON.stringify(decisions)})`);
}

function cardOf(item, decisions = []) {
  return inClient(`attentionCardHtml(${JSON.stringify(item)}, 0, ${JSON.stringify(decisions)})`);
}

// ---------------------------------------------------------------------------
// acceptance criterion 1: no domain-specific branch, proved rather than
// inspected
// ---------------------------------------------------------------------------

describe('the presentation carries no domain vocabulary, derived from the fixtures themselves (T-0489, T-0510)', () => {
  // The two B-03 fixtures and the two attention-envelope fixtures (T-0509).
  // The last two are the interesting ones for the attention view: it is shaped
  // around the envelope's keys, which are the convention's and not a domain's,
  // so what is left in their vocabulary is their own — and none of it may have
  // reached the renderer.
  for (const [label, build] of [
    ['signal fixture', buildSignalItem],
    ['run fixture', buildRunItem],
    ['full-envelope fixture', buildFullEnvelopeItem],
    ['sparse-envelope fixture', buildSparseEnvelopeItem],
  ]) {
    it(`the ${label}'s domain vocabulary appears nowhere in the item-presentation section`, () => {
      const contractKeys = contractKeySetOf(loadSchema());
      const stripped = stripProse(itemPresentationSource());
      const vocabulary = domainVocabularyOf(build(), contractKeys);
      assert.ok(vocabulary.length > 0, `the ${label} produced no domain vocabulary at all`);
      for (const term of vocabulary) {
        assert.ok(
          !sourceContainsTerm(term, stripped),
          `"${term}" appears as an identifier or string literal in the item-presentation section — ` +
            'the UI has been shaped around this fixture\'s domain'
        );
      }
    });
  }

  it('fires when a domain term is planted as an identifier in the section, so the check is not vacuous', () => {
    const real = stripProse(itemPresentationSource());
    assert.ok(!sourceContainsTerm('diff_ref', real), 'diff_ref is already present; pick another probe term');
    const planted = `${real}\nconst _leak_probe = 'diff_ref';\n`;
    assert.ok(sourceContainsTerm('diff_ref', planted), 'the probe was not planted correctly');
    assert.ok(!sourceContainsTerm('diff_ref', real));
  });

  it('both B-03 fixtures render through the exact same functions with no exception, one call each', () => {
    const signal = wireItem(buildSignalItem());
    const run = supersededWireItem(buildRunItem());
    const out = inClient(`
      JSON.stringify({
        cards: [attentionCardHtml(${JSON.stringify(signal)}, 0, []), attentionCardHtml(${JSON.stringify(run)}, 1, [])],
        details: [attentionDetailHtml(${JSON.stringify(signal)}, []), attentionDetailHtml(${JSON.stringify(run)}, [])],
      });
    `);
    const { cards, details } = JSON.parse(out);
    assert.ok(cards.every((h) => typeof h === 'string' && h.length > 0));
    assert.ok(details.every((h) => typeof h === 'string' && h.length > 0));
  });

  // The T-0510 pair, and the criterion it is named in: the fully-populated
  // envelope and the one that declares a category and almost nothing else draw
  // through the same two functions, one call each, with the absent parts simply
  // not drawn.
  it('both attention fixtures render through the exact same functions with no exception, one call each', () => {
    const full = wireItem(buildFullEnvelopeItem());
    const sparse = wireItem(buildSparseEnvelopeItem());
    const out = inClient(`
      JSON.stringify({
        cards: [attentionCardHtml(${JSON.stringify(full)}, 0, []), attentionCardHtml(${JSON.stringify(sparse)}, 1, [])],
        details: [attentionDetailHtml(${JSON.stringify(full)}, []), attentionDetailHtml(${JSON.stringify(sparse)}, [])],
      });
    `);
    const { cards, details } = JSON.parse(out);
    assert.ok(cards.every((h) => typeof h === 'string' && h.length > 0));
    assert.ok(details.every((h) => typeof h === 'string' && h.length > 0));
  });

  // Structural, and the counterpart of "the page holds no evidence type→class
  // map" below: the group arrives derived (server/items.js, ATTENTION_GROUPS)
  // and a second copy of that table here could file an item under a group its
  // producer never named. There is no category string in the section at all.
  it('the client holds no map, object or switch turning a category into a group (T-0510)', () => {
    const stripped = stripProse(itemPresentationSource());
    for (const category of Object.keys(ATTENTION_GROUPS)) {
      assert.ok(
        !stripped.includes(`'${category}'`) && !stripped.includes(`"${category}"`),
        `the category "${category}" appears in the item-presentation section — the client is deriving a group of its own`
      );
    }
    assert.ok(!/\battentionGroup\b/.test(stripped), 'the client imports or reimplements attentionGroup()');
    // What it does hold is a table keyed by the GROUP the server computed —
    // labels only, the same shape TRUST_CLASS_INFO has for a class.
    assert.ok(/\bATTENTION_GROUP_KEY\b/.test(stripped), 'the group→label table is gone; this check would then prove nothing');
  });
});

// ---------------------------------------------------------------------------
// acceptance criterion 2: absence stays absent
// ---------------------------------------------------------------------------

describe('an item missing an optional part renders without it, and without a placeholder that implies a value (T-0489, T-0510)', () => {
  it('no context, no evidence, no envelope: no section is drawn for any of them', () => {
    const item = wireItem({
      schema_version: SCHEMA_VERSION,
      producer: 'bare-producer',
      item_id: 'bare-1',
      statement: 'nothing extra was supplied',
    });
    const html = detailOf(item);
    assert.ok(!html.includes('<dl class="item-context">'), 'an empty context drew a definition list anyway');
    assert.ok(!html.includes('<ul class="item-evidence-list">'), 'no evidence drew a list anyway');
    assert.ok(!html.includes('Evidence'), 'an item with no evidence drew the evidence section anyway');
    assert.ok(!html.includes('Context'), 'an item with no context drew the context section anyway');
    assert.ok(!html.includes('item-foreign'), 'no foreign field drew a foreign-fields section anyway');
    // Nor any of the envelope's own sections, which an undeclared envelope has
    // nothing to fill: not an empty heading, not a placeholder, not a dash.
    for (const heading of ['Why you are seeing this', 'What changed', 'Recommendation', 'Uncertainty and limitations']) {
      assert.ok(!html.includes(heading), `an item with no envelope drew the "${heading}" section anyway`);
    }
    // item_value_empty, the one placeholder this page has, and the only thing
    // that could imply the producer sent something it did not.
    assert.ok(!html.includes('class="empty">—'), 'a placeholder dash reached a detail with nothing to place');
  });

  // The live shape this rework was measured against: a producer that declares
  // the envelope and then says almost nothing inside it, two of its keys being
  // an explicit null on the wire.
  it('the sparse envelope draws its group and its statement, and no section it has nothing for', () => {
    const item = wireItem(buildSparseEnvelopeItem());
    const html = detailOf(item);
    assert.match(html, /attention-group-chip/, 'the group chip is the one thing this item always has');
    assert.match(html, /What happened/);
    for (const heading of ['Why you are seeing this', 'What changed', 'Recommendation', 'Uncertainty and limitations']) {
      assert.ok(!html.includes(heading), `"${heading}" was drawn for an item that supplied nothing for it`);
    }
    assert.ok(!html.includes('Responses this producer'), 'a producer that declared no responses drew the responses line anyway');
    // And on the card: no recommendation line, no confidence, no counts it
    // cannot fill — but the evidence count, which it can.
    const card = cardOf(item);
    assert.ok(!card.includes('attention-recommendation'), 'the card drew a recommendation block for an item with none');
    assert.ok(!card.includes('attention-confidence'), 'the card drew a confidence for an item with none');
    assert.ok(!card.includes('uncertainty'), 'the card drew an uncertainty count for an item with none');
    // What it DOES draw for the five entries it has: what they REST ON, class
    // by class (T-0519). Two are of a type this build has never seen, and they
    // reach the card as UNKNOWN rather than being counted in with the rest.
    assert.match(card, /trust-reported"[^>]*>Reported<span class="attention-trust-n">2</);
    assert.match(card, /trust-observed"[^>]*>Observed<span class="attention-trust-n">1</);
    assert.match(card, /trust-unknown"[^>]*>Unknown type<span class="attention-trust-n">2</);
  });

  it('an evidence entry with no `at` and no foreign keys draws neither', () => {
    const item = wireItem({
      schema_version: SCHEMA_VERSION,
      producer: 'p',
      item_id: 'i',
      statement: 's',
      evidence: [{ type: 'report', ref: 'a claim' }],
    });
    const html = detailOf(item);
    assert.ok(!html.includes('item-evidence-at'), 'no `at` drew the `at` span anyway');
    assert.ok(!html.includes('item-evidence-foreign'), 'no foreign keys drew the foreign-count span anyway');
  });

  it('an item with no evidence at all still has a builder that says so, unchanged (T-0489)', () => {
    // The detail draws no evidence SECTION when there is no evidence, so this
    // is the branch's own proof: itemEvidenceHtml is untouched by T-0510 and
    // still states absence rather than drawing an empty list.
    const html = inClient(`itemEvidenceHtml([])`);
    assert.match(html, /No evidence was supplied\./);
    assert.ok(!html.includes('<ul'), 'the empty branch drew a list anyway');
  });

  it('a current item draws no revision flag; a superseded one draws one that says "superseded", not "current"', () => {
    const raw = { schema_version: SCHEMA_VERSION, producer: 'p', item_id: 'i', statement: 's' };
    const currentHtml = cardOf(wireItem(raw));
    const supersededHtml = cardOf(supersededWireItem(raw));
    assert.ok(!currentHtml.includes('item-revision-flag'), 'a current item drew a revision flag anyway');
    assert.ok(supersededHtml.includes('item-revision-flag'), 'a superseded item drew no revision flag at all');
    const flagText = supersededHtml.match(/<span class="item-revision-flag"[^>]*>([^<]*)<\/span>/)[1];
    assert.strictEqual(flagText, 'superseded');
  });
});

// ---------------------------------------------------------------------------
// acceptance criterion 3/4: trust class visible, distinguishable, and
// structurally unable to promote AI_INFERRED to anything else
// ---------------------------------------------------------------------------

describe('trust class is visible per evidence entry and the classes are distinguishable (T-0489)', () => {
  it('each of the four classes gets its own css class and its own label text', () => {
    const item = wireItem({
      schema_version: SCHEMA_VERSION,
      producer: 'p',
      item_id: 'i',
      statement: 's',
      evidence: [
        { type: 'report', ref: 'r1' }, // REPORTED
        { type: 'session', ref: 'r2' }, // OBSERVED
        { type: 'ai', ref: 'r3' }, // AI_INFERRED
        { type: 'telepathy', ref: 'r4' }, // UNKNOWN
      ],
    });
    const html = detailOf(item);
    const chips = [...html.matchAll(/<span class="trust-flag ([\w-]+)"[^>]*>([^<]*)<\/span>/g)].map((m) => [
      m[1],
      m[2],
    ]);
    assert.strictEqual(chips.length, 4);
    const [css, label] = [chips.map((c) => c[0]), chips.map((c) => c[1])];
    assert.deepStrictEqual(css, ['trust-reported', 'trust-observed', 'trust-ai', 'trust-unknown']);
    // Every label text is distinct - no two classes read the same way.
    assert.strictEqual(new Set(label).size, 4, `labels are not all distinct: ${label.join(', ')}`);
  });

  it('the page holds no function that maps an evidence TYPE to a class (decision 2)', () => {
    // Structural, not textual: evidenceClass() itself is server/parser.js, and
    // this asserts the client never reimplements it. TRUST_CLASS_INFO is keyed
    // by class name (REPORTED/OBSERVED/AI_INFERRED/UNKNOWN) and is read only
    // through trustClassInfo(), which looks a CLASS up - it takes no evidence
    // type as input anywhere in this file.
    const stripped = stripProse(itemPresentationSource());
    assert.ok(!/\bevidenceClass\b/.test(stripped), 'the client imports or reimplements evidenceClass()');
    // The only table keyed by a class name; nothing else in the section is.
    const tableCount = (stripped.match(/\bTRUST_CLASS_INFO\b/g) || []).length;
    assert.ok(tableCount >= 2, 'TRUST_CLASS_INFO should be defined once and read at least once');
  });

  it('an unrecognised class fails closed to the UNKNOWN presentation, never to OBSERVED or AI_INFERRED', () => {
    const out = inClient(`JSON.stringify([trustClassInfo('nonsense').css, trustClassInfo(undefined).css])`);
    assert.deepStrictEqual(JSON.parse(out), ['trust-unknown', 'trust-unknown']);
  });

  it('no styling or markup can make an AI_INFERRED chip and an OBSERVED chip render identically', () => {
    const ai = inClient(`trustFlagHtml('AI_INFERRED')`);
    const observed = inClient(`trustFlagHtml('OBSERVED')`);
    assert.notStrictEqual(ai, observed);
    // AI_INFERRED is the one filled chip (a deliberate design choice: see the
    // CSS comment on .trust-flag.trust-ai) - never bare-outlined the way the
    // other three are.
    assert.match(ai, /trust-ai/);
    assert.doesNotMatch(observed, /trust-ai/);
  });
});

// ---------------------------------------------------------------------------
// house standard: the hostile-payload render, always on, no skip
// ---------------------------------------------------------------------------

const LT = '<';
const GT = '>';
const HANDLER = "fetch('/api/task/T-0007/start',{method:'POST'})";
const ATTACK = `${LT}img src=x onerror="${HANDLER}"${GT}`;

function hostileWireItem() {
  return supersededWireItem({
    schema_version: SCHEMA_VERSION,
    producer: ATTACK,
    item_id: ATTACK,
    statement: ATTACK,
    context: {
      kind: 'attention-item',
      category: ATTACK,
      why: ATTACK,
      what_changed: ATTACK,
      recommendation: ATTACK,
      confidence: ATTACK,
      uncertainty: [ATTACK],
      limitations: [ATTACK],
      responses: [ATTACK],
      [ATTACK]: ATTACK,
      nested: { [ATTACK]: [ATTACK, 7, null] },
    },
    evidence: [{ type: ATTACK, ref: ATTACK, at: ATTACK }],
    [ATTACK]: ATTACK, // an unrecognised (foreign) top-level field
  });
}

// A stored decision whose actor and reason are the newest untrusted input on
// the page: typed by a person, stored, read back, and drawn again in three
// places (T-0510).
function hostileDecisionFor(item) {
  return {
    actor: ATTACK,
    subject: { kind: 'item', id: item.subject_id },
    type: 'approve',
    reason: ATTACK,
    context: '',
    recorded: ATTACK,
    foreign: [],
    subjectForeign: [],
    raw: {},
  };
}

describe('a hostile payload renders as text and produces no markup, everywhere the client writes innerHTML (T-0489, T-0387)', () => {
  it('the card and the detail both escape a fully hostile item', () => {
    const item = hostileWireItem();
    const log = recordInnerHtml(() =>
      inClient(`
        var el = document.createElement('div');
        el.innerHTML = attentionCardHtml(${JSON.stringify(item)}, 0, []);
        var d = document.createElement('div');
        d.innerHTML = attentionDetailHtml(${JSON.stringify(item)}, []);
      `)
    );
    assert.strictEqual(log.length, 2, 'the card and the detail must both write innerHTML');
    for (const entry of log) {
      assert.ok(!entry.html.includes(LT + 'img'), `hostile markup reached innerHTML raw: ${entry.html}`);
      assert.ok(!entry.html.includes(LT + 'script'), `hostile markup reached innerHTML raw: ${entry.html}`);
    }
    // Not vacuous (T-0182): the escaped form must actually be present, or
    // nothing was proved about whether the value reached the page at all.
    const joined = log.map((e) => e.html).join('\n');
    const escaped = '&lt;img src=x onerror=&quot;' + HANDLER + '&quot;&gt;';
    assert.ok(joined.includes(escaped), 'the escaped payload never reached the page');
  });

  it('the foreign field name, every context key/value, and every envelope string are escaped too', () => {
    const item = hostileWireItem();
    const html = detailOf(item);
    assert.ok(!html.includes(LT + 'img'), 'hostile markup reached the page raw');
    const occurrences = html.split('&lt;img src=x onerror=&quot;' + HANDLER + '&quot;&gt;').length - 1;
    assert.ok(
      occurrences >= 5,
      `expected the payload to reach the page repeatedly (producer/id/statement/why/recommendation/context/evidence/foreign); saw ${occurrences}`
    );
  });

  it('the whole view escapes a hostile item, and an "unreadable" count with no items still says so safely', () => {
    const withItem = inClient(`attentionViewHtml([${JSON.stringify(hostileWireItem())}], [], { showHidden: true })`);
    assert.ok(!withItem.includes(LT + 'img'), 'hostile markup reached the view raw');
    const empty = inClient(`attentionViewHtml([], [], { unreadable: 3 })`);
    assert.ok(!empty.includes(LT + 'img'));
    assert.match(empty, /No external items have been accepted yet\./);
    assert.match(empty, /3 stored record\(s\) could not be read/);
  });

  // The actor and the reason are typed by a person and drawn at three sites.
  // All three, in one test, because a value that is escaped in two of them and
  // raw in the third is exactly the hole this file exists to catch.
  it('a decision whose actor and reason carry a payload renders as text on the card, in the current block and in the history', () => {
    const item = hostileWireItem();
    const decision = hostileDecisionFor(item);
    const card = cardOf(item, [decision]);
    const detail = detailOf(item, [decision, decision]);
    for (const [where, html] of [['card', card], ['detail', detail]]) {
      assert.ok(!html.includes(LT + 'img'), `hostile decision text became markup in the ${where}`);
    }
    const escaped = '&lt;img src=x onerror=&quot;' + HANDLER + '&quot;&gt;';
    assert.ok(card.includes(escaped), 'the decision actor never reached the card badge');
    // The current block and both history rows: three sites in the detail.
    const inDetail = detail.split(escaped).length - 1;
    assert.ok(inDetail >= 6, `expected the actor and the reason at the current block and both history rows; saw ${inDetail}`);
  });
});

// ---------------------------------------------------------------------------
// documentation: where this file's checks stop, mirroring tests/ui-xss.test.js
// ---------------------------------------------------------------------------
// This file drives attentionCardHtml/attentionDetailHtml/attentionViewHtml
// directly with an item read out of the real store, not through the full
// loadAttention() fetch path - tests/attention-view.test.js drives that, and
// tests/item-read-api.test.js covers GET /api/item itself. It does not drive a
// real DOM or a real browser; tests/item-browser.test.js is what proves the
// payload is inert where a real browser exists on the machine, per the
// Correction 2026-09-02.
