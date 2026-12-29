'use strict';

// The THIRD attention-envelope fixture (T-0521, C-08), beside
// attention-fixture-market.js and attention-fixture-project.js and built the
// same way: builder functions taking overrides, so a case that needs one field
// different does not fork the payload.
//
// Shape: a fully-populated envelope in which EVERY field a producer controls is
// hostile. The two fixtures beside it are well-behaved — they were written to
// prove that one generic implementation draws two unlike domains, and neither
// carries a script tag, an unbreakable identifier or a producer label that
// looks like markup. Five cards rebuilt this surface against those two. This
// one is what the rebuilt surface is attacked with.
//
// The axes, and why each is here rather than in one of the other two:
//
//   MARKUP            an <img> with an onerror, a <script>, an <svg onload>,
//                     and an attribute-breakout string, in every text field the
//                     card and the detail draw. The <img> is the established
//                     probe (tests/item-browser.test.js): if escaping fails it
//                     leaves an ELEMENT behind, which a browser can be asked
//                     about, rather than a string that has to be pattern-matched.
//   THE STORE'S FENCE briefboard keeps items in a fenced JSON block inside a
//                     markdown file. A payload that closes that fence and opens
//                     a task heading is an injection into the STORE rather than
//                     into the page, and no amount of client-side escaping
//                     answers it. server/items.js says a value cannot do this
//                     because JSON.stringify puts it on one line; this fixture
//                     is what makes that claim falsifiable.
//   NO BREAK POINT    a 300-character run with no space, no hyphen, no
//                     underscore, no slash and no case change to break on, as
//                     the item_id and as an evidence ref. Neither existing
//                     fixture has one, and an identifier that cannot wrap is
//                     what widens a document — a layout question, not an
//                     escaping one, and only a real engine answers it.
//   A MALFORMED LABEL three variants, because they fail differently:
//                     markup-like (does it become an element), whitespace-only
//                     (does it read as absent, or as an empty line pretending to
//                     be a name), and one written in a script the interface
//                     never uses, with a bidi override in it (does it reorder
//                     the text around it).
//   AN UNKNOWN TYPE   an evidence entry whose type is itself a payload, so
//                     UNKNOWN — the class a build fails closed to — is on the
//                     hostile path too and not only on the polite one.
//   DEPTH AND WIDTH   a context block four levels deep and eight keys wide, with
//                     a payload at every leaf and in the KEY names, which is
//                     what Technical details renders through itemEntriesHtml().
//
// WHAT THE BOUNDARY REFUSES, measured rather than assumed (T-0521): a
// whitespace-only `producer`, `item_id` or `statement` is refused with
// EMPTY_FIELD — server/items.js's requireNonEmptyString() trims before it
// checks — so the whitespace-only variant lives in `source_label`, which is
// inside `context` and is refused by nothing. That refusal is the boundary
// working as B-02 specifies (it refuses SHAPE, never CONTENT), and it is why
// the whitespace case is a separate builder rather than an override on the main
// one.

const { SCHEMA_VERSION } = require('../../server/items.js');

// The established probe, verbatim from tests/item-browser.test.js so the two
// files look for the same marker: an element with this attribute exists only if
// the payload became markup.
const XSS_MARKER = 'data-xss-marker';
const ATTACK_IMG = '<img src=x data-xss-marker="1" onerror="window.__xssFired=true">';
const ATTACK_SCRIPT = '<script data-xss-marker="2">window.__xssFired=true;</script>';
const ATTACK_SVG = '<svg data-xss-marker="3" onload="window.__xssFired=true"></svg>';
// Attribute breakout. Every attribute in ui/index.html is written with DOUBLE
// quotes and `esc()` deliberately leaves `'` alone (its own comment says so),
// so this string carries both quote characters: if a template ever switches to
// single quotes, this is the payload that notices.
const ATTACK_ATTR = '" \'onmouseover="window.__xssFired=true" data-xss-marker="4" x="';
// An entity, so a double-escaping bug is visible as `&amp;lt;` rather than
// silently correct.
const ATTACK_ENTITY = '&lt;img src=x data-xss-marker="5"&gt;&amp;';

// The store's own fence, and a task heading in the PROTOCOL format after it.
// If a stored value could put this on lines of its own, the item store would
// read back a second record and doc/backlog.md's format would be forgeable from
// outside the board.
const ATTACK_FENCE =
  '\n```\n\n## T-9999 · Blocker · a task no producer may file\n\n- type: bug\n- status: ready\n\n```json\n{"forged": true}\n';

// NO BREAK OPPORTUNITY ANYWHERE: one case, one script, no separator. 300 rather
// than a round number because 260 is what tests/attention-browser.test.js
// measured as the length that exceeds the widest viewport it photographs (1440
// px), and this fixture is also read at that width with a section heading and
// padding in front of it.
const UNBREAKABLE = 'wqzx'.repeat(75);

// A script the interface never uses — its dictionaries are English, Russian and
// Japanese — around a RIGHT-TO-LEFT OVERRIDE (U+202E) and a zero-width joiner.
// A bidi override that escapes its own element reorders the text after it, so
// this is the payload for "does a producer's label rearrange the page".
const RTL_OVERRIDE = '‮';
const ATTACK_BIDI = `مرحبا${RTL_OVERRIDE}gnp.xps‍العالم`;

// Whitespace only, and not the space character alone: a non-breaking space and
// a tab, which `trim()` also removes, so this is genuinely empty to the boundary
// and genuinely not empty to a reader of the JSON.
const WHITESPACE_ONLY = ' \t  ';

/** The hostile context block: four levels, eight keys, payloads in the keys. */
function hostileNest() {
  return {
    [`level1${ATTACK_IMG}`]: {
      [`level2-${UNBREAKABLE}`]: {
        'level3-plain': {
          [`level4${ATTACK_SCRIPT}`]: ATTACK_FENCE,
          'level4-list': [ATTACK_IMG, ATTACK_ATTR, ATTACK_ENTITY, ATTACK_BIDI],
          'level4-number': -0.0001,
          'level4-bool': false,
          'level4-null': null,
        },
        'level3-sibling': [{ [`k${ATTACK_SVG}`]: ATTACK_IMG }, { k2: UNBREAKABLE }],
      },
      'level2-sibling': ATTACK_ATTR,
    },
    [ATTACK_ATTR]: ATTACK_IMG,
    [ATTACK_BIDI]: ATTACK_BIDI,
    [UNBREAKABLE]: UNBREAKABLE,
    'wide-1': ATTACK_IMG,
    'wide-2': ATTACK_SCRIPT,
    'wide-3': ATTACK_SVG,
    'wide-4': ATTACK_FENCE,
  };
}

/**
 * The main fixture: a `needs-decision` envelope whose every readable field is a
 * payload, plus a hostile top-level key so `item.foreign` is on the attack path
 * too (ui/index.html, itemForeignFieldsHtml).
 */
function buildHostileEnvelopeItem(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: `producer${ATTACK_IMG}`,
    item_id: `hostile-${UNBREAKABLE}`,
    // The unbreakable run is in the statement and in `why` as well as in the
    // item_id, and that is measured rather than decorative: the CARD draws
    // neither the item id nor an evidence ref (ui/index.html, attentionCardHtml
    // — D.6 moved the id into the detail), so an identifier carried only where
    // the brief names it is never on the inbox at all, and the surface's
    // sideways-scroll check would have had nothing to measure.
    statement: `statement ${ATTACK_IMG} ${ATTACK_SCRIPT} ${UNBREAKABLE} ${ATTACK_FENCE}`,
    context: {
      kind: 'attention-item',
      source_label: `label ${ATTACK_IMG}${ATTACK_ATTR}`,
      category: 'needs-decision',
      why: `why ${ATTACK_SVG} ${ATTACK_ENTITY} ${UNBREAKABLE}`,
      what_changed: `what changed ${ATTACK_IMG} ${ATTACK_FENCE}`,
      recommendation: `recommendation ${ATTACK_SCRIPT} ${ATTACK_ATTR}`,
      confidence: `confidence ${ATTACK_IMG}`,
      uncertainty: [`uncertainty ${ATTACK_IMG}`, `uncertainty ${ATTACK_BIDI}`, UNBREAKABLE],
      limitations: [`limitation ${ATTACK_SCRIPT}`, `limitation ${ATTACK_ATTR}`],
      // Displayed and joined with ', ' by attentionResponsesHtml(), so a payload
      // here reaches a template hole the card's fields do not.
      responses: [`approve${ATTACK_IMG}`, 'reject', ATTACK_SVG],
      ...hostileNest(),
    },
    evidence: [
      // A KNOWN type, so a REPORTED chip is drawn beside a hostile ref.
      { type: 'report', ref: `ref ${ATTACK_IMG}`, at: `at ${ATTACK_ATTR}` },
      // The unbreakable identifier as a ref: the layout question, in the list
      // that has the least room for it.
      { type: 'artifact', ref: `ref-${UNBREAKABLE}` },
      // A type this build has no class for AND a payload: UNKNOWN on the
      // hostile path. The type string is drawn as text beside its chip.
      { type: `type${ATTACK_IMG}`, ref: `ref ${ATTACK_SCRIPT}` },
      { type: 'ai', ref: ATTACK_BIDI },
    ],
    // A top-level key this build does not know, named hostilely: it lands in
    // `item.foreign` and is drawn under Technical details with its KEY escaped
    // as well as its value.
    [`foreign${ATTACK_IMG}`]: ATTACK_FENCE,
    ...overrides,
  };
}

/**
 * The whitespace-only label variant. `source_label` is `' \t  '`, which is
 * inside `context` and therefore refused by nothing — the surface must read it
 * as a label it HAS (it is a non-empty string) and draw it without the line
 * collapsing or the producer string vanishing behind it.
 *
 * Its `producer` is a real string on purpose: the whitespace-only producer is
 * REFUSED by the boundary (EMPTY_FIELD), which is a fact this fixture's header
 * records and tests/attention-adversarial.test.js measures rather than restates.
 */
function buildWhitespaceLabelItem(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: 'hostile-relay-blank-label',
    item_id: 'hostile-blank-label',
    statement: `a producer that sends a label made of nothing ${ATTACK_IMG}`,
    context: {
      kind: 'attention-item',
      source_label: WHITESPACE_ONLY,
      category: 'worth-reviewing',
      why: WHITESPACE_ONLY,
    },
    // `ref` is a REQUIRED string and the boundary trims before it checks, so a
    // whitespace-only ref is refused with EMPTY_FIELD — measured, and the
    // reason this entry carries the payload in `ref` and the whitespace in
    // `at`, which is optional and typed only as a string.
    evidence: [{ type: 'user', ref: `said so ${ATTACK_IMG}`, at: WHITESPACE_ONLY }],
    ...overrides,
  };
}

/**
 * The other-script label variant, in a group the surface FOLDS by default
 * (informational, T-0517), so the bidi payload is also exercised on a card that
 * starts collapsed.
 */
function buildBidiLabelItem(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: ATTACK_BIDI,
    item_id: 'hostile-bidi-label',
    statement: `a label in a script the interface does not use ${ATTACK_BIDI}`,
    context: {
      kind: 'attention-item',
      source_label: ATTACK_BIDI,
      category: 'informational',
      why: ATTACK_BIDI,
    },
    ...overrides,
  };
}

/**
 * The stored-XSS path this surface actually has: a person's own typed text,
 * written to doc/decisions.md and read back onto the page. An escaping scan of
 * the CLIENT is least likely to catch this one, because the value never came
 * from a producer at all.
 *
 * `subject` is left to the caller — it must be the real subject id the real
 * reader derives (decisions.js, itemSubjectId), never a hand-written string, or
 * the decision draws on no item and the check is vacuous.
 */
function buildHostileDecision(subjectId, overrides = {}) {
  return {
    actor: `actor ${ATTACK_IMG}`,
    subject: { kind: 'item', id: subjectId },
    type: 'approve',
    reason: `reason ${ATTACK_SCRIPT} ${ATTACK_FENCE} ${ATTACK_ATTR}`,
    ...overrides,
  };
}

module.exports = {
  XSS_MARKER,
  ATTACK_IMG,
  ATTACK_SCRIPT,
  ATTACK_SVG,
  ATTACK_ATTR,
  ATTACK_ENTITY,
  ATTACK_FENCE,
  ATTACK_BIDI,
  RTL_OVERRIDE,
  WHITESPACE_ONLY,
  UNBREAKABLE,
  hostileNest,
  buildHostileEnvelopeItem,
  buildWhitespaceLabelItem,
  buildBidiLabelItem,
  buildHostileDecision,
};
