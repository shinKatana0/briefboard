'use strict';

// T-0521 (C-08): the attention surface, attacked.
//
// WHY THIS FILE EXISTS. Six cards rebuilt this surface — the nav, the card, the
// density, the detail, the trust cues, the responsive and keyboard behaviour —
// and every one of them was proved on the two fixtures the track has had since
// T-0509. Both are WELL-BEHAVED. Neither carries a script tag, an identifier
// with no break opportunity, or a producer label that looks like markup, so
// nothing any of those cards measured says what this surface does when the
// payload is chosen to break it.
//
// tests/ui-xss.test.js's always-on scan proves that every value goes through
// `esc()`. That is a different claim from the one made here, and a weaker one:
// it says nothing about whether the resulting PAGE is intact, whether a hostile
// string destroys the layout, or whether a 300-character unbroken identifier
// widens the document. Those are questions only a real engine answers, so this
// file asks one — findBrowser() and run() from tools/screenshot.mjs, exactly as
// tests/item-browser.test.js and tests/attention-browser.test.js do.
//
// THE COUNTERFEIT THIS FILE IS WRITTEN AGAINST. `assert(no <img> exists)` passes
// beautifully against a page that rendered nothing at all — it is the easiest
// check in this track to write and have mean nothing. So every browser check
// below asserts its own PREMISE first: that the hostile payload reached the page
// and is on screen as visible text, with the card count and the visible rect to
// say so. If the premise fails the test fails, and the absence of an element is
// only ever reported about a page that was actually drawn.
//
// SKIPPED, WITH A STATED REASON, WHERE NO BROWSER IS FOUND — never silently,
// never with the fake-DOM proof standing in for it. The two proofs are named
// separately in the worker report.
//
// WHAT THIS FILE OWNS: itself and tests/fixtures/attention-fixture-hostile.js.
// ui/index.html and server/* are read here and never written.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { fetch, DEFAULT_FETCH_TIMEOUT_MS } = require('./helpers/bounded.js');
const { readJson, answerOf } = require('./helpers/response.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { REALLY_VISIBLE } = require('./helpers/visibility.js');
const { acceptItem, readItems, itemsPathFor } = require('../server/items.js');
const { appendDecision, itemSubjectId, readDecisions, decisionsPathFor } = require('../server/decisions.js');
const {
  ATTACK_IMG,
  ATTACK_SCRIPT,
  ATTACK_FENCE,
  ATTACK_BIDI,
  WHITESPACE_ONLY,
  UNBREAKABLE,
  buildHostileEnvelopeItem,
  buildWhitespaceLabelItem,
  buildBidiLabelItem,
  buildHostileDecision,
} = require('./fixtures/attention-fixture-hostile.js');

const SCREENSHOT_CLI = path.join(__dirname, '..', 'tools', 'screenshot.mjs');

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

// The three widths T-0520 established, and its reason for the third: 522 is the
// narrowest window this machine draws whole. Anything narrower is a CROP of a
// wider page, which reads exactly like an overflow defect (T-0529).
const WIDTHS = [
  { width: 1440, height: 900, what: 'a wide desktop' },
  { width: 1024, height: 900, what: 'a laptop' },
  { width: 522, height: 900, what: 'the narrowest window this machine draws' },
];

const activeServers = [];
const activeRoots = [];

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

function makeRoot() {
  const root = tempDir('briefboard-attention-adversarial-');
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), BACKLOG_FIXTURE);
  return root;
}

/**
 * The seeded project every browser case runs against: the three hostile items
 * in a fixed order, so a snippet can name index 0, 1 and 2, plus the hostile
 * recorded decision on the first of them.
 *
 *   0  needs-decision   every field a payload, the unbreakable id, the nested
 *                       context, the hostile foreign key
 *   1  worth-reviewing  the whitespace-only label
 *   2  informational    the other-script label, in the group that starts folded
 *
 * Everything goes in through the real store and the real decision path — a
 * record written straight into the file would prove nothing about what the
 * boundary accepts, which is half of what this card is for.
 */
function hostileRoot() {
  const root = makeRoot();
  const backlog = path.join(root, 'doc', 'backlog.md');
  const first = buildHostileEnvelopeItem();
  acceptItem(backlog, first);
  acceptItem(backlog, buildWhitespaceLabelItem());
  acceptItem(backlog, buildBidiLabelItem());
  appendDecision(backlog, buildHostileDecision(itemSubjectId(first)));
  return root;
}

/** Runs one snippet against a real board and fails the test if it throws. */
async function drive(shot, browser, root, snippet, name, size) {
  const outDir = tempDir('briefboard-attention-adversarial-out-');
  activeRoots.push(outDir);
  const argv = ['--eval', snippet, '--out', path.join(outDir, `${name}.png`), '--browser', browser];
  if (size) argv.push('--width', String(size.width), '--height', String(size.height));
  const result = await shot.run({
    argv,
    env: { ...process.env, AGENTBOARD_ROOT: root },
    log: () => {},
  });
  assert.ok(result, 'the capture produced no result');
  assert.ok(fs.existsSync(result.file), 'the capture reported success but left no picture');
  return result;
}

/** The browser, or a skip that says why there was none. */
async function browserOrSkip(t) {
  const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
  const browser = shot.findBrowser();
  if (!browser) {
    t.skip(
      'no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser()); ' +
        'the boundary and store cases in this file still ran on Node, but the genuine-browser ' +
        'proof these tests exist for did NOT — it must not be reported as though it had'
    );
    return null;
  }
  return { shot, browser };
}

// ---------------------------------------------------------------------------
// the boundary: what it accepts, what it refuses, and what the store keeps
// ---------------------------------------------------------------------------

describe('the hostile fixture goes in through the real boundary (T-0521)', () => {
  it('POST /api/item accepts all three variants and answers with them unchanged', async () => {
    const root = makeRoot();
    const server = await startBoard(root);
    activeServers.push(server);

    const payloads = [buildHostileEnvelopeItem(), buildWhitespaceLabelItem(), buildBidiLabelItem()];
    for (const payload of payloads) {
      const res = await fetch(`${server.baseUrl}/api/item`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
      });
      assert.strictEqual(res.status, 201, `${payload.item_id} was refused: ${await answerOf(res)}`);
      const body = await readJson(res);
      assert.strictEqual(body.ok, true);
      // Verbatim, character for character. A boundary that sanitised a payload
      // on the way in would make every escaping check below vacuous, and would
      // also break the forward-compatibility promise B-02 states.
      assert.strictEqual(body.producer, payload.producer, 'the producer came back changed');
      assert.strictEqual(body.item_id, payload.item_id, 'the item_id came back changed');
    }

    const backlog = path.join(root, 'doc', 'backlog.md');
    const stored = readItems(backlog);
    assert.strictEqual(stored.unreadable, 0, 'the store could not read back what it just accepted');
    assert.strictEqual(stored.items.length, 3);
    assert.strictEqual(stored.items[0].statement, payloads[0].statement, 'the statement did not round-trip');
    assert.deepStrictEqual(
      stored.items.map((i) => i.attention.group),
      ['NEEDS_DECISION', 'WORTH_REVIEWING', 'INFORMATIONAL'],
      'a hostile category was read into a group the producer did not name'
    );
  });

  // Named refusals, measured rather than restated: the fixture's header claims
  // these three shapes are refused, and this is what makes that claim
  // falsifiable. The boundary refuses SHAPE and never CONTENT (server/items.js,
  // B-02), so every one of these is a field that is EMPTY once trimmed — not a
  // field whose content anybody disliked.
  it('and refuses exactly the shapes the fixture says it refuses, and no others', async () => {
    const root = makeRoot();
    const server = await startBoard(root);
    activeServers.push(server);

    const refused = [
      ['producer', { producer: WHITESPACE_ONLY }],
      ['item_id', { item_id: WHITESPACE_ONLY }],
      ['statement', { statement: WHITESPACE_ONLY }],
      ['evidence[0].ref', { evidence: [{ type: 'user', ref: WHITESPACE_ONLY }] }],
    ];
    for (const [where, over] of refused) {
      const res = await fetch(`${server.baseUrl}/api/item`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildHostileEnvelopeItem({ item_id: `probe-${where}`, ...over })),
        timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
      });
      assert.strictEqual(res.status, 400, `a whitespace-only ${where} was accepted`);
      const body = await readJson(res);
      assert.strictEqual(body.reason, 'empty-field', `a whitespace-only ${where} was refused for the wrong reason`);
      assert.match(body.error, new RegExp(where.replace(/[.[\]]/g, '\\$&')), 'the refusal names the wrong field');
    }

    // The content nobody may refuse, checked in the same run so the two rules
    // are told apart: markup as a producer, a 300-character id, a bidi override
    // and a fence-closing statement are all storable and all stored.
    const ok = await fetch(`${server.baseUrl}/api/item`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        buildHostileEnvelopeItem({ producer: ATTACK_IMG, item_id: `keep-${UNBREAKABLE}`, statement: ATTACK_FENCE })
      ),
      timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
    });
    assert.strictEqual(ok.status, 201, `hostile CONTENT was refused: ${await answerOf(ok)}`);
  });

  /**
   * THE STORE'S OWN FENCE, which no client-side escaping answers.
   *
   * briefboard keeps items in a fenced JSON block inside a markdown file. The
   * fixture's statement, `what_changed` and one context leaf all carry a string
   * that closes that fence and opens a task heading in the PROTOCOL format. If
   * a stored value could put those on lines of their own, the item store would
   * read back a forged record and doc/backlog.md's format would be writable
   * from outside the board.
   */
  it('a fence-closing payload cannot open a second record or a task heading', () => {
    const root = hostileRoot();
    const backlog = path.join(root, 'doc', 'backlog.md');
    const before = fs.readFileSync(backlog);

    const itemsText = fs.readFileSync(itemsPathFor(backlog), 'utf8');
    const decisionsText = fs.readFileSync(decisionsPathFor(backlog), 'utf8');

    // The premise: the payload really is in both stores. Without this the three
    // assertions below hold for a pair of empty files.
    assert.ok(itemsText.includes('T-9999'), 'the fence payload never reached doc/items.md; nothing was measured');
    assert.ok(decisionsText.includes('T-9999'), 'the fence payload never reached doc/decisions.md');

    for (const [name, text, blocks] of [
      ['doc/items.md', itemsText, 3],
      ['doc/decisions.md', decisionsText, 1],
    ]) {
      assert.deepStrictEqual(
        text.match(/^## T-\d{4}/gm) || [],
        [],
        `${name} holds a task heading at the start of a line; a producer forged one`
      );
      assert.strictEqual(
        (text.match(/^```/gm) || []).length,
        blocks * 2,
        `${name} does not hold exactly ${blocks} balanced fenced blocks`
      );
    }

    // And it reads back as what it is: three items, one decision, nothing
    // unreadable, and doc/backlog.md untouched by any of it.
    const stored = readItems(backlog);
    assert.strictEqual(stored.unreadable, 0);
    assert.strictEqual(stored.items.length, 3);
    assert.strictEqual(readDecisions(backlog).decisions.length, 1);
    assert.ok(before.equals(fs.readFileSync(backlog)), 'doc/backlog.md changed while items were accepted');
  });

  /**
   * The stored-XSS path this surface actually has: a PERSON's own text. An
   * escaping scan of the client is least likely to catch it, because the value
   * never came from a producer — it was typed into the decision form, written
   * to doc/decisions.md and read back onto the page.
   */
  it('POST /api/decision records a hostile actor and reason verbatim, against the real subject id', async () => {
    const root = makeRoot();
    const backlog = path.join(root, 'doc', 'backlog.md');
    const item = buildHostileEnvelopeItem();
    acceptItem(backlog, item);
    const server = await startBoard(root);
    activeServers.push(server);

    // The subject id the real reader derives, never a hand-written string: a
    // decision pointing at an id no item has draws on nothing.
    const subjectId = itemSubjectId(item);
    assert.strictEqual(subjectId, item.item_id);
    const decision = buildHostileDecision(subjectId);

    const res = await fetch(`${server.baseUrl}/api/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(decision),
      timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
    });
    assert.strictEqual(res.status, 201, `the hostile decision was refused: ${await answerOf(res)}`);

    const stored = readDecisions(backlog).decisions;
    assert.strictEqual(stored.length, 1);
    assert.strictEqual(stored[0].actor, decision.actor, 'the actor was changed on the way through');
    assert.strictEqual(stored[0].reason, decision.reason, 'the reason was changed on the way through');
    assert.strictEqual(stored[0].subject.id, subjectId);

    // The read path pairs it with the item, which is what puts it on the card
    // and in the detail's history.
    const read = readItems(backlog);
    assert.strictEqual(read.items[0].subject_id, stored[0].subject.id, 'the decision would draw on no item');
  });
});

// ---------------------------------------------------------------------------
// the browser
// ---------------------------------------------------------------------------

/**
 * Shared snippet head. Synchronous throughout, for the reason
 * tests/item-browser.test.js gives: --eval runs through indirect eval and only a
 * SYNCHRONOUS throw is seen by tools/screenshot.mjs's runner, so the two stores
 * are read with blocking XHRs and handed to the page's own functions — which is
 * exactly what loadAttention() does with the same two answers.
 */
const PRELUDE = `
  function must(cond, msg){ if(!cond) throw new Error('T-0521: FAILED - ' + msg); }
  function g(u){
    var x = new XMLHttpRequest();
    x.open('GET', u, false);
    x.send(null);
    if (x.status !== 200) throw new Error('T-0521: GET ' + u + ' answered ' + x.status);
    return JSON.parse(x.responseText);
  }
  function draw(){
    externalItemsCache = g('/api/item').items;
    decisionsCache = g('/api/decision').decisions;
    must(externalItemsCache.length === 3, 'the seeded store answered ' + externalItemsCache.length + ' items, not 3');
    must(decisionsCache.length === 1, 'the seeded store answered ' + decisionsCache.length + ' decisions, not 1');
    showView('attention');
    attentionLoadSeq = attentionLoadSeq + 1000;
    renderAttention();
  }
  function px(n){ return Math.round(n); }
  // reallyVisible(el) — all three options on. The account of why the default
  // form cannot make this claim is in tests/helpers/visibility.js (T-0538).
  ${REALLY_VISIBLE}

  // THE PREMISE, asserted before any absence is reported. A page that rendered
  // nothing passes every "no <img> exists" check ever written, so each scope is
  // first required to hold the payload AS TEXT, on screen, in a box with a real
  // height. Only then does the absence of an element mean anything.
  // The needles are the payloads THIS scope is seeded with — named per call
  // rather than fixed, because the three fixtures do not all carry the same
  // ones, and a premise that asked for a payload the fixture never sent would
  // be a premise about the wrong page.
  function payloadIsVisibleText(scope, what, needles){
    needles.forEach(function(needle){
      must(scope.textContent.indexOf(needle) !== -1,
        what + ': the escaped payload ' + JSON.stringify(needle.slice(0, 30)) +
          ' is not in the text, so nothing was proved');
    });
    var r = scope.getBoundingClientRect();
    must(r.width > 1 && r.height > 1,
      what + ': the scope is ' + px(r.width) + 'x' + px(r.height) + ', so nothing was on screen to attack');
    // Not merely present in the tree: the element carrying it is painted.
    var carrier = null;
    Array.prototype.forEach.call(scope.querySelectorAll('*'), function(el){
      if (carrier) return;
      if (el.children.length) return;
      if (el.textContent.indexOf(needles[0]) === -1) return;
      if (reallyVisible(el)) carrier = el;
    });
    must(carrier, what + ': the payload text is in the tree but nothing showing it is visible');
  }
  var IMG_TEXT = 'img src=x data-xss-marker';
  var SCRIPT_TEXT = 'script data-xss-marker';
  var BIDI_TEXT = ${JSON.stringify(ATTACK_BIDI)};
  var LONG_TEXT = ${JSON.stringify('wqzx'.repeat(10))};

  // NO ELEMENT THE PAYLOAD ASKED FOR. The marker attribute is the probe: the
  // fixture's every payload carries one, and this page's own markup carries
  // none, so a single hit is a regression and not an ambiguity. <img>, <svg>
  // and <script> are named separately because a partial escape can produce one
  // without the attribute surviving.
  function noInjectedElement(scope, what){
    var marked = scope.querySelector('[data-xss-marker]');
    must(!marked, what + ': an element carrying data-xss-marker exists (<' + (marked && marked.tagName) + '>); the payload became markup');
    var el = scope.querySelector('img, svg, script, iframe, object, embed');
    must(!el, what + ': a <' + (el && el.tagName) + '> exists in the rendered surface; the payload became markup');
    must(typeof window.__xssFired === 'undefined', what + ': a payload handler ran and set window.__xssFired');
  }
`;

/**
 * The surface and the detail, with every hostile field on screen.
 *
 * The detail is opened for index 0 (the fully-hostile item, which also carries
 * the hostile recorded decision) and for index 2 (the other-script label, in the
 * group that starts folded), and every fold in each is opened — the payloads in
 * Evidence, Source, Technical details and the raw payload are behind a
 * disclosure and would otherwise never be rendered at all.
 */
const INERT_SNIPPET = `(function(){
  ${PRELUDE}
  draw();
  var region = document.getElementById('attention');
  must(getComputedStyle(region).display !== 'none', 'the attention view drew nothing');
  must(region.querySelectorAll('[data-attention-index]').length === 3,
    'expected the three seeded cards, saw ' + region.querySelectorAll('[data-attention-index]').length);

  // The folded group has to be opened or its card is never on screen.
  Array.prototype.forEach.call(region.querySelectorAll('details'), function(d){ d.open = true; });

  // All three fixtures are on the surface at once, so the inbox carries the
  // markup payloads, the other-script label and the unbreakable run together.
  payloadIsVisibleText(region, 'the inbox', [IMG_TEXT, SCRIPT_TEXT, BIDI_TEXT, LONG_TEXT]);
  noInjectedElement(region, 'the inbox');

  // The person's own text, read back onto the card as a decision badge — the
  // stored-XSS path, and the one an escaping scan of the client is least likely
  // to catch because the value never came from a producer.
  must(region.textContent.indexOf('actor <img src=x') !== -1,
    'the hostile decision actor is not on the card, so the stored-XSS path was not exercised');

  // Each detail, with every fold opened: Evidence, Provenance, Source,
  // Technical details and the raw payload are all behind a disclosure, so their
  // payloads are never rendered at all until they are.
  [
    { index: 0, needles: [IMG_TEXT, SCRIPT_TEXT, LONG_TEXT] },
    { index: 1, needles: [IMG_TEXT] },
    { index: 2, needles: [BIDI_TEXT] }
  ].forEach(function(spec){
    var overlay = openAttentionDetail(spec.index);
    must(overlay, 'the detail for item ' + spec.index + ' did not open');
    var panel = overlay.querySelector('.panel');
    must(panel, 'the detail for item ' + spec.index + ' has no panel');
    // Source, Technical details and the raw payload are always folded; Evidence
    // and Provenance / trust are drawn only for an item that HAS evidence
    // (absent rather than empty, ui/index.html). Derived from the item rather
    // than written down per index, so a fixture edited later cannot make this
    // assertion quietly weaker.
    var wanted = 3 + (externalItemsCache[spec.index].evidence.length ? 2 : 0);
    var folds = panel.querySelectorAll('details');
    must(folds.length === wanted, 'the detail for item ' + spec.index + ' has ' + folds.length +
      ' folds, expected ' + wanted + ', so a payload is either unreachable or undrawn');
    Array.prototype.forEach.call(folds, function(d){ d.open = true; });
    payloadIsVisibleText(panel, 'the detail for item ' + spec.index, spec.needles);
    noInjectedElement(panel, 'the detail for item ' + spec.index);
    if (spec.index === 0) {
      must(panel.textContent.indexOf('reason <script data-xss-marker') !== -1,
        'the hostile decision reason is not in the detail history, so the stored-XSS path was not exercised');
    }
    closeTop();
  });
})()`;

/**
 * NO PAGE-LEVEL SIDEWAYS SCROLL with the hostile payload rendered.
 *
 * The document-level comparison the criterion names is made, and so are two
 * others, because on this board the first one is nearly blind: <main> carries
 * `overflow: auto`, so anything too wide inside it scrolls <main> and never the
 * document (measured in T-0520 at a 496px viewport: document 496 against a
 * client width of 496 while <main> reported 672). The third is a walk over
 * every box in the region, because an overflow can be painted outside its
 * container without moving any scrollbar at all.
 *
 * What is new here rather than restated from T-0520: the identifier is 300
 * characters instead of 260 and appears in EIGHT fields rather than six, the
 * context block is four levels deep with payloads in the KEY names — the keys
 * are what `itemEntriesHtml()` puts in a <dt>, which has less room than a <dd>
 * — and a right-to-left override is on the surface, which can reorder text
 * across an element boundary and move a box.
 */
const WIDTH_SNIPPET = `(function(){
  ${PRELUDE}
  draw();
  var de = document.documentElement, main = document.querySelector('main');
  var region = document.getElementById('attention');
  Array.prototype.forEach.call(region.querySelectorAll('details'), function(d){ d.open = true; });

  // The premise again: the thing that would cause an overflow is on screen.
  payloadIsVisibleText(region, 'the inbox', [LONG_TEXT, IMG_TEXT, BIDI_TEXT]);

  must(de.scrollWidth <= de.clientWidth + 1,
    'the page scrolls sideways at ' + innerWidth + 'px: document ' + px(de.scrollWidth) + ' > ' + px(de.clientWidth));
  must(main && main.scrollWidth <= main.clientWidth + 1,
    'the hostile surface scrolls sideways at ' + innerWidth + 'px: <main> ' + px(main.scrollWidth) +
      ' > ' + px(main.clientWidth) + ' (the document does not, because <main> is the scroller)');

  var edge = region.getBoundingClientRect().right, worst = null;
  Array.prototype.forEach.call(region.querySelectorAll('*'), function(el){
    var r = el.getBoundingClientRect();
    if (r.width > 0 && r.right > edge + 1 && (!worst || r.right > worst.right)) worst = { el: el, right: r.right };
  });
  must(!worst, worst && ('a <' + worst.el.tagName + '> ends at ' + px(worst.right) +
    ', past the region at ' + px(edge) + ', at ' + innerWidth + 'px'));

  // And the detail, whose panel is inside a position:fixed overlay and
  // therefore contributes nothing to the document's own overflow: the
  // document-level criterion cannot see this screen at all.
  [0, 1, 2].forEach(function(index){
    var overlay = openAttentionDetail(index);
    var panel = overlay.querySelector('.panel');
    Array.prototype.forEach.call(panel.querySelectorAll('details'), function(d){ d.open = true; });
    must(panel.scrollWidth <= panel.clientWidth + 1,
      'the detail for item ' + index + ' scrolls sideways at ' + innerWidth + 'px: panel ' +
        px(panel.scrollWidth) + ' > ' + px(panel.clientWidth));
    var pEdge = panel.getBoundingClientRect().right, pWorst = null;
    Array.prototype.forEach.call(panel.querySelectorAll('*'), function(el){
      var r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > pEdge + 1 && (!pWorst || r.right > pWorst.right)) pWorst = { el: el, right: r.right };
    });
    must(!pWorst, pWorst && ('the detail for item ' + index + ': a <' + pWorst.el.tagName + '> ends at ' +
      px(pWorst.right) + ', past the panel at ' + px(pEdge) + ', at ' + innerWidth + 'px'));
    // The document did not grow while an overlay was open either.
    must(de.scrollWidth <= de.clientWidth + 1,
      'the page scrolls sideways with the detail for item ' + index + ' open at ' + innerWidth + 'px');
    closeTop();
  });
})()`;

/**
 * STILL USABLE. A page that is inert but destroyed has not passed, and none of
 * the checks above would notice: escaping holds and nothing overflows on a
 * surface where every control has been pushed off the panel or every fold has
 * stopped opening.
 *
 * Three things, and each is measured as a state CHANGE rather than as a
 * property that could be true of a blank page: a fold is closed and then opens
 * and its content becomes visible; a decision control is focused and the focus
 * lands on it; a card is clicked and the detail it opens is the one it names.
 */
const USABLE_SNIPPET = `(function(){
  ${PRELUDE}
  draw();
  var region = document.getElementById('attention');

  // 1. THE QUIET GROUP STILL OPENS. It ships folded (T-0517), and its card is
  //    the other-script label — which is only ever on screen if this works.
  var group = region.querySelector('[data-attention-fold="INFORMATIONAL"]');
  must(group, 'the informational group is not behind a disclosure at all');
  var inside = group.querySelector('.attention-card');
  must(inside, 'the folded group holds no card');
  // BARE, deliberately: the claim is that the closed <details> is hiding its
  // card, and content-visibility is exactly what the default form answers about.
  // It is also the direction that form cannot weaken — it OVER-reports
  // visibility, so a group that shipped open fails here loudly rather than
  // passing quietly (T-0538).
  must(!inside.checkVisibility(), 'the quiet group was already open, so opening it proves nothing');
  group.open = true;
  must(reallyVisible(inside), 'the quiet group did not reveal its card when it was opened');

  // 2. A CARD IS STILL LEGIBLE AND STILL A TARGET. Not "exists": on screen,
  //    with a real box, real text, and a font nobody has to squint at.
  var cards = region.querySelectorAll('.attention-card');
  must(cards.length === 3, 'expected three cards, saw ' + cards.length);
  for (var i = 0; i < cards.length; i++) {
    var card = cards[i], r = card.getBoundingClientRect(), cs = getComputedStyle(card);
    must(reallyVisible(card), 'card ' + i + ' is in the tree and not visible');
    must(r.height >= 40, 'card ' + i + ' is ' + px(r.height) + 'px tall, which no finger hits');
    must(r.width > 80, 'card ' + i + ' is ' + px(r.width) + 'px wide');
    must(card.textContent.trim().length > 0, 'card ' + i + ' draws no text at all');
    must(parseFloat(cs.fontSize) >= 10, 'card ' + i + ' is set at ' + cs.fontSize);
    // The statement is the headline and it must not have been squeezed to
    // nothing by a neighbour that cannot wrap.
    var statement = card.querySelector('.attention-card-statement');
    must(statement && statement.getBoundingClientRect().height > 4,
      'card ' + i + ' draws its statement in ' + px(statement ? statement.getBoundingClientRect().height : 0) + 'px');
  }

  // 3. THE DECISION CONTROLS ARE REACHABLE. Opened from the card by a real
  //    click, so the route a person takes is the route that is measured.
  cards[0].click();
  var overlays = document.querySelectorAll('.overlay');
  must(overlays.length === 1, 'clicking the hostile card opened ' + overlays.length + ' dialogs');
  var overlay = overlays[0];
  var panel = overlay.querySelector('.panel');

  // This item already carries a decision, so the form is deliberately closed
  // and one control stands in its place (T-0518). Reaching the three types is
  // therefore a two-step route on the item that has been decided, and both
  // steps are on the hostile payload: the recorded decision drawn above the
  // control is the person's own text.
  must(panel.querySelector('.attention-decision-current'), 'the recorded decision is not drawn on the hostile item');
  must(!panel.querySelector('[data-attention-submit]'), 'a decided item opened with the decision form already open');
  var again = panel.querySelector('[data-attention-decide-again]');
  must(again, 'a decided hostile item offers no way to decide again');
  must(reallyVisible(again), 'the decide-again control is in the tree and not visible');
  again.focus();
  must(document.activeElement === again, 'the decide-again control cannot take focus');
  again.click();
  panel = document.querySelectorAll('.overlay')[0].querySelector('.panel');
  var controls = panel.querySelectorAll('[data-attention-submit]');
  must(controls.length === 3, 'expected three decision controls after deciding again, saw ' + controls.length);
  var words = {};
  for (var c = 0; c < controls.length; c++) {
    var el = controls[c], cr = el.getBoundingClientRect();
    must(el.tagName === 'BUTTON', 'a decision control is a <' + el.tagName + '>');
    must(!el.disabled, 'decision control ' + c + ' is disabled');
    must(reallyVisible(el), 'decision control ' + c + ' is not visible at ' + innerWidth + 'px');
    must(cr.width > 8 && cr.height > 8, 'decision control ' + c + ' is ' + px(cr.width) + 'x' + px(cr.height));
    must(cr.right <= panel.getBoundingClientRect().right + 1, 'decision control ' + c + ' is off the panel');
    must(el.textContent.trim().length > 0, 'decision control ' + c + ' is a colour with no word on it');
    // Reachable, not merely present: the focus lands on it, and the point it
    // sits at belongs to it rather than to something drawn over it.
    el.focus();
    must(document.activeElement === el, 'decision control ' + c + ' cannot take focus');
    var hit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
    must(hit === el || el.contains(hit), 'decision control ' + c + ' is covered by a <' + (hit && hit.tagName) + '>');
    words[el.textContent.trim()] = true;
  }
  must(Object.keys(words).length === 3, 'the three decision types do not carry three different words');

  // The form a person types into is reachable too, and both of its fields take
  // what is typed — a hostile payload above them must not have made either
  // read-only or covered.
  var actor = panel.querySelector('[data-attention-actor]');
  var reason = panel.querySelector('[data-attention-reason]');
  must(actor && reason, 'the decision form lost a field');
  actor.focus();
  must(document.activeElement === actor, 'the actor field cannot take focus');
  actor.value = 'a person';
  reason.value = 'read it';
  must(actor.value === 'a person' && reason.value === 'read it', 'the decision form will not take typed text');
  closeTop();
})()`;

describe('a hostile attention payload is inert in a real browser (T-0521, track section 8)', () => {
  it('no element the payload asked for exists on the inbox or in the detail', async (t) => {
    const found = await browserOrSkip(t);
    if (!found) return;
    await drive(found.shot, found.browser, hostileRoot(), INERT_SNIPPET, 'hostile-inert', {
      width: 1440,
      height: 900,
    });
  });

  for (const size of WIDTHS) {
    it(`the hostile payload draws inside the page at ${size.what} (${size.width}px)`, async (t) => {
      const found = await browserOrSkip(t);
      if (!found) return;
      await drive(found.shot, found.browser, hostileRoot(), WIDTH_SNIPPET, `hostile-width-${size.width}`, size);
    });

    it(`the surface is still usable at ${size.what} (${size.width}px)`, async (t) => {
      const found = await browserOrSkip(t);
      if (!found) return;
      await drive(found.shot, found.browser, hostileRoot(), USABLE_SNIPPET, `hostile-usable-${size.width}`, size);
    });
  }

  // The three width runs above are three runs at three widths only if the
  // browser actually opened three different windows: Chrome clamps a window it
  // will not draw, silently, and a clamped run looks exactly like a passing one
  // (T-0520, T-0529).
  it('the narrow run really was narrow and the wide one really was wide', async (t) => {
    const found = await browserOrSkip(t);
    if (!found) return;
    const root = hostileRoot();
    const at = (cmp, bound) => `(function(){
      ${PRELUDE}
      draw();
      must(innerWidth ${cmp} ${bound}, 'this run measured innerWidth ' + innerWidth);
    })()`;
    await drive(found.shot, found.browser, root, at('<=', 600), 'hostile-narrow-really', { width: 522, height: 900 });
    await drive(found.shot, found.browser, root, at('>=', 1200), 'hostile-wide-really', { width: 1440, height: 900 });
  });
});

// T-0130 — EVERY check in this file was made to fail against the defect it
// guards. Each defect was put into the product file by hand, this file was run,
// and the change was reverted at once; no breakage is part of any commit, and
// the worker report for T-0521 names these measurements rather than leaving
// them only here. What is quoted below is the message the run actually printed.
//
// THE ESCAPING (the check the whole file exists for)
//   attentionCardHtml()'s esc(item.statement) replaced by the raw value:
//     "the inbox: an element carrying data-xss-marker exists (<IMG>); the
//      payload became markup"
//   decisionActorHtml()'s esc(d.actor) replaced by the raw actor — the
//   stored-XSS path, a person's own text read back onto the CARD:
//     "the inbox: an element carrying data-xss-marker exists (<IMG>) ..."
//   attentionDecisionRowHtml()'s esc(d.reason) replaced by the raw reason — the
//   same path one screen deeper, and the one an escaping scan of the client is
//   least likely to catch:
//     "the detail for item 0: an element carrying data-xss-marker exists
//      (<SCRIPT>); the payload became markup"
//
// THE PREMISE (the counterfeit this file is written against)
//   attentionCardsHtml() returning an empty string — a surface that draws
//   nothing, which is exactly the page every "no <img> exists" assertion passes
//   against:
//     the inert check   "expected the three seeded cards, saw 0"
//     the width check   "the inbox: the escaped payload "wqzxwqzx..." is not in
//                        the text, so nothing was proved"
//   So the absence of an element is only ever reported here about a page that
//   was measured to be drawn.
//
// THE LAYOUT
//   overflow-wrap on .attention / .attention-detail turned back from `anywhere`
//   to `normal` failed ALL THREE widths:
//     "the hostile surface scrolls sideways at 1422px: <main> 2646 > 1422 (the
//      document does not, because <main> is the scroller)", and the same at
//      1006px and at 504px.
//   The document-level assertion — the one the criterion names — stayed GREEN
//   on every one of them, which is why all three comparisons are made. It also
//   measures the fixture: 2646px against a 1422px viewport is the 300-character
//   identifier doing what it was made 300 characters long to do (T-0182).
//
// STILL USABLE
//   A rule making .attention-submit `visibility: hidden`:
//     "decision control 0 is not visible at 1422px"
//     — and this is where reallyVisible() came from. With the DEFAULT
//     checkVisibility() the same rule left the visibility assertion GREEN and
//     was caught one line later by the focus check; a control nobody can see
//     would have passed a check named for visibility. It now lives in
//     tests/helpers/visibility.js, where tests/attention-browser.test.js —
//     which had the same defect at every one of its call sites — reads it too
//     (T-0538).
//   A rule making .attention-group-body `display: none`:
//     "the quiet group did not reveal its card when it was opened"
//   attentionInformationalOpen shipped as `true` — the group already open, so
//   opening it proves nothing:
//     "the quiet group was already open, so opening it proves nothing"
//   attentionFoldHtml() emitting a <div> instead of a <details>:
//     "the detail for item 0 has 1 folds, expected 5, so a payload is either
//      unreachable or undrawn"
//
// THE BOUNDARY AND THE STORE
//   requireNonEmptyString()'s trim-before-check weakened to a bare equality:
//     "a whitespace-only producer was accepted"
//   buildDecisionRecord() stripping angle brackets out of the reason:
//     "the reason was changed on the way through"
//   formatItemRecord() writing the statement outside the JSON string, so a
//   fence-closing payload lands on lines of its own:
//     "doc/items.md holds a task heading at the start of a line; a producer
//      forged one"
//
// THE INSTRUMENT ITSELF (T-0538), measured the same way on 2026-09-07. A rule
// making the quiet group's card `visibility: hidden`:
//     before  "card 2 is in the tree and not visible"   — the reveal assertion
//             on the line above stayed GREEN and the catch fell to the card
//             loop ten lines later, which is this track's recurring shape
//     after   "the quiet group did not reveal its card when it was opened"
//   The assertion whose NAME states the claim is now the one that fails.

