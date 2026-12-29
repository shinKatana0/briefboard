'use strict';

// T-0510: the attention inbox as a VIEW — the half tests/item-presentation.test.js
// does not cover. That file owns the presentation properties of one item (no
// domain vocabulary, absence stays absent, trust chips, hostile payloads); this
// one owns the surface: the two views, the grouping, the two hidden
// populations, and the decision controls end to end against a fake wire.
//
// The item shapes are never hand-written here. Every one goes through the REAL
// store (acceptItem) and the REAL reader (readItems), so the attention
// envelope, the derived group, `current` and the subject id are the server's —
// a fixture that could produce a group by itself would make these assertions
// about the fixture rather than about the code (T-0182).
//
// WHAT THIS FILE OWNS: tests/attention-view.test.js only. ui/index.html and
// server/* are read here and never written.
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { stripProse } = require('./helpers/js-source.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { loadHtml, loadUiScript, createSandbox, runInSandbox } = require('./helpers/ui-harness.js');
const { tagAttributes } = require('./helpers/markup.js');
const { SCHEMA_VERSION, ATTENTION_CONTEXT_KEYS, acceptItem, readItems } = require('../server/items.js');
const { readDecision } = require('../server/decisions.js');
const { EVIDENCE_TYPES } = require('../server/parser.js');
const { buildFullEnvelopeItem } = require('./fixtures/attention-fixture-market.js');
const { buildSparseEnvelopeItem } = require('./fixtures/attention-fixture-project.js');

const UI_SRC = loadUiScript();
const UI_HTML = loadHtml();

const SECTION_START = '// ---------- external items (T-0489, B-05) ----------';
const SECTION_END = '// ---------- create a task from the board (T-0074) ----------';

function attentionSectionSource() {
  const start = UI_SRC.indexOf(SECTION_START);
  const end = UI_SRC.indexOf(SECTION_END);
  assert.ok(start !== -1 && end !== -1 && end > start, 'the item-presentation section banners moved or were removed');
  return UI_SRC.slice(start, end);
}

/** The body of one top-level function of the section, brace to brace. */
function functionSource(name) {
  const src = attentionSectionSource();
  const head = src.indexOf(`function ${name}(`);
  assert.ok(head !== -1, `${name}() is not in the attention section`);
  const end = src.indexOf('\n}', head);
  assert.ok(end !== -1, `${name}() has no closing brace at the top level`);
  return src.slice(head, end + 2);
}

// ---------------------------------------------------------------------------
// the wire: real store in, real read out
// ---------------------------------------------------------------------------

function wireItems(payloads) {
  const root = tempDir('briefboard-attention-view-');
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

function envelopeItem(over = {}, envelope = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: 'a-producer',
    item_id: 'an-item',
    statement: 'something happened elsewhere',
    ...over,
    context: { kind: 'attention-item', ...envelope },
  };
}

/**
 * A record carrying a type this build has never heard of, put through the REAL
 * reader — which is where `escalate` becomes `null`, and the only reason the
 * page can tell an unknown type from a known one at all. Written by hand the
 * fixture would carry the string through, and every assertion below would be
 * about a wire that does not exist (T-0182).
 */
function unknownTypeRecord(over = {}) {
  const read = readDecision({ type: 'escalate', subject: { kind: 'item', id: 'an-item' }, actor: 'Ines', ...over });
  assert.strictEqual(read.type, null, 'the reader let an unknown decision type through, so this fixture proves nothing');
  return read;
}

/** One decision record exactly as GET /api/decision answers it. */
function decisionRecord(over = {}) {
  return {
    actor: 'Dana',
    subject: { kind: 'item', id: 'an-item' },
    type: 'approve',
    reason: '',
    context: '',
    recorded: '2026-09-06 10:00:00',
    foreign: [],
    subjectForeign: [],
    raw: {},
    ...over,
  };
}

// ---------------------------------------------------------------------------
// the sandbox: a fake wire the page talks to
// ---------------------------------------------------------------------------

function answer(status, body) {
  return Promise.resolve({
    ok: status < 400,
    status,
    json: () => Promise.resolve(body),
  });
}

/**
 * A sandbox whose fetch answers /api/item and /api/decision from `state`, and
 * records every POST. A POST also APPENDS to the decision list, the way the
 * append-only store does — so the reload the page performs afterwards sees
 * exactly what a real one would.
 */
function boardSandbox(state) {
  const s = {
    items: [],
    decisions: [],
    itemsUnreadable: 0,
    decisionsUnreadable: 0,
    itemStatus: 200,
    decisionStatus: 200,
    postStatus: 201,
    postError: '',
    posts: [],
    calls: [],
    throwOn: null,
    ...state,
  };
  const sandbox = createSandbox({
    // A function expression rather than a method shorthand, so the hygiene scan
    // in tests/suite-hygiene.test.js does not read this DEFINITION of a fake
    // wire as a real, unbounded fetch CALL: nothing here reaches a socket.
    fetch: function (url, opts) {
      s.calls.push({ url, opts });
      if (s.throwOn === url) return Promise.reject(new Error('network down'));
      if (url === '/api/item') {
        return s.itemStatus === 200
          ? answer(200, { items: s.items, unreadable: s.itemsUnreadable })
          : answer(s.itemStatus, { error: 'items are only served to a loopback address' });
      }
      if (url === '/api/decision') {
        if (opts && opts.method === 'POST') {
          const sent = JSON.parse(opts.body);
          s.posts.push(sent);
          if (s.postStatus >= 400) return answer(s.postStatus, { error: s.postError });
          s.decisions = s.decisions.concat([
            decisionRecord({
              actor: sent.actor,
              subject: sent.subject,
              type: sent.type,
              reason: sent.reason,
              recorded: '2026-09-06 12:00:0' + s.posts.length,
            }),
          ]);
          return answer(201, { ok: true });
        }
        return s.decisionStatus === 200
          ? answer(200, { decisions: s.decisions, unreadable: s.decisionsUnreadable })
          : answer(s.decisionStatus, { error: 'decisions are only served to a loopback address' });
      }
      return answer(200, { tasks: [] });
    },
  });
  return { sandbox, state: s };
}

// The nav's needs-decision count reads BOTH stores once as the page loads,
// before any view has been entered (T-0514 and decision D.3 of the track; the
// decision store joined it with D.15, which made the count a fact about both).
// Every count below is about what a SWITCH, a frame or a write asked for after
// that, so the two load reads are named and subtracted here rather than
// silently absorbed into each expected number — and the test named after these
// constants is what holds the start-up to exactly one read of each.
const STARTUP_ITEM_READS = 1;
const STARTUP_DECISION_READS = 1;

function itemReads(state) {
  return state.calls.filter((c) => c.url === '/api/item').length - STARTUP_ITEM_READS;
}

function decisionReads(state) {
  return (
    state.calls.filter((c) => c.url === '/api/decision' && !(c.opts && c.opts.method)).length -
    STARTUP_DECISION_READS
  );
}

/** Run one snippet in a fresh page. Returns whatever the snippet returns. */
function run(code, state) {
  const { sandbox, state: s } = boardSandbox(state || {});
  const result = runInSandbox(UI_SRC, sandbox, code);
  return { result, sandbox, state: s };
}

/** The three dictionaries, read out of the page's own I18N object. */
function dictionaries() {
  return JSON.parse(run(`JSON.stringify(I18N)`).result);
}

/** The same, for a snippet that returns a promise. */
async function runAsync(code, state) {
  const box = run(code, state);
  box.result = await box.result;
  return box;
}

// Drives the view the way a person does: switch to it, let the load settle,
// then run the snippet. Returns whatever the snippet returns.
function inView(snippet) {
  return `(async function () {
    showView('attention');
    await new Promise(function (r) { setTimeout(r, 0); });
    await new Promise(function (r) { setTimeout(r, 0); });
    ${snippet}
  })()`;
}

// ---------------------------------------------------------------------------
// 1. two views, one switch
// ---------------------------------------------------------------------------

describe('the board has two views and switching between them changes nothing else (T-0510)', () => {
  const BOARD_SIG = `
    function boardSig() {
      var out = [];
      ['backlog', 'open', 'ready', 'in_progress', 'review', 'done', 'cancelled'].forEach(function (st) {
        var head = columnHeads[st] ? columnHeads[st].innerHTML : (stripSummaries[st] ? stripSummaries[st].innerHTML : '');
        var cards = scrollContainers[st].children.map(function (c) { return c.innerHTML; }).join('~');
        out.push(st + '#' + head + '|' + cards);
      });
      return out.join('\\n');
    }
    tasks = [
      { id: 'T-1', priority: 'Major', title: 'one', type: 'feature', status: 'ready', created: '2026-01-01', closed: '', briefs: [] },
      { id: 'T-2', priority: 'Minor', title: 'two', type: 'bug', status: 'review', created: '2026-01-02', closed: '', briefs: [] }
    ];
    render();
  `;

  it('opens on the task board, and the board is identical after a round trip through ATTENTION', async () => {
    const { result } = await runAsync(
      `(async function () {
        // The page's own load() is in flight when the script ends; let it land
        // before anything is measured, or what is compared is a board that had
        // not finished drawing yet.
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        ${BOARD_SIG}
        var before = boardSig();
        var startedOnBoard = currentView;
        showView('attention');
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        var onAttention = {
          view: currentView,
          boardHidden: document.getElementById('board').hidden === true,
          attentionHidden: document.getElementById('attention').hidden === true,
          pressed: document.getElementById('open-items').getAttribute('aria-pressed'),
          doneStripHidden: document.getElementById('strip-done').hidden === true
        };
        var drewBoth = {
          cards: (document.getElementById('attention').innerHTML.match(/data-attention-index=/g) || []).length,
          tasks: scrollContainers.ready.children.length + scrollContainers.review.children.length
        };
        showView('board');
        var back = {
          view: currentView,
          boardHidden: document.getElementById('board').hidden === true,
          attentionHidden: document.getElementById('attention').hidden === true,
          pressed: document.getElementById('open-items').getAttribute('aria-pressed')
        };
        return JSON.stringify({
          startedOnBoard: startedOnBoard,
          same: before === boardSig(),
          onAttention: onAttention,
          back: back,
          drewBoth: drewBoth
        });
      })()`,
      { items: wireItems([buildFullEnvelopeItem(), buildSparseEnvelopeItem()]) }
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.startedOnBoard, 'board', 'the board did not open on the task view');
    assert.ok(out.same, 'the task board rendered differently after a round trip through the attention view');
    // A board holding tasks AND items draws both, and neither drawing disturbs
    // the other's state: the two views coexist rather than replacing each other.
    assert.deepStrictEqual(out.drewBoth, { cards: 2, tasks: 2 });
    assert.deepStrictEqual(out.onAttention, {
      view: 'attention',
      boardHidden: true,
      attentionHidden: false,
      pressed: 'true',
      doneStripHidden: true,
    });
    assert.deepStrictEqual(out.back, {
      view: 'board',
      boardHidden: false,
      attentionHidden: true,
      pressed: 'false',
    });
  });

  it('each surface has its own named control, and both are real buttons (keyboard reach comes with them)', () => {
    // Two <button>s and not one that flips (T-0514): a single control could not
    // say which surface you were on, and a person on TASKS never saw the word
    // ATTENTION offered to them. Tab and Enter reach both exactly as they
    // reached the one.
    assert.match(UI_HTML, /<button id="open-board" class="view-tab" type="button" aria-pressed="true">/);
    assert.match(UI_HTML, /<button id="open-items" class="view-tab" type="button" aria-pressed="false">/);
    const { result } = run(`(function () {
      var seen = [];
      document.getElementById('open-items').click();
      seen.push(currentView);
      document.getElementById('open-board').click();
      seen.push(currentView);
      // The surface you are already on: the same call, and it lands where it is.
      document.getElementById('open-board').click();
      seen.push(currentView);
      return JSON.stringify(seen);
    })()`);
    assert.deepStrictEqual(JSON.parse(result), ['attention', 'board', 'board']);
  });

  it('toggleView() still reaches both directions, for the captures and the tests that drive it', () => {
    const { result } = run(`(function () {
      var seen = [];
      toggleView();
      seen.push(currentView);
      toggleView();
      seen.push(currentView);
      return JSON.stringify(seen);
    })()`);
    assert.deepStrictEqual(JSON.parse(result), ['attention', 'board']);
  });

  it('the inactive region carries `hidden`, not a class that only hides it on screen', () => {
    const section = attentionSectionSource();
    assert.ok(/document\.getElementById\('attention'\)\.hidden = /.test(section), 'the attention region is not hidden with `hidden`');
    assert.ok(/document\.getElementById\('board'\)\.hidden = /.test(section), 'the board region is not hidden with `hidden`');
    assert.ok(!/style\.display/.test(section), 'a region is hidden with display, which leaves it in the accessibility tree');
  });

  it('the attention region exists in <main> beside the board and starts hidden', () => {
    // The same claim this used to make, and no longer a spelling of the whole
    // tag (T-0527): `hidden` had to be the last attribute with `>` right after
    // it, so any attribute added to the region failed a case about none of them.
    const attention = tagAttributes(UI_HTML, 'section', 'attention');
    assert.ok(attention, 'the attention region is not a <section id="attention"> in the shipped markup');
    assert.strictEqual(attention.class, 'attention');
    assert.ok('hidden' in attention, 'the attention region does not start hidden in the markup');
    // `<main>` is matched with its own `>` because the word also appears in the
    // page's prose above it, and indexOf would find the sentence first.
    const main = UI_HTML.slice(UI_HTML.indexOf('<main>'), UI_HTML.indexOf('</main>'));
    assert.match(main, /<section[^>]*\bid="attention"/, 'the attention region is not inside <main>');
    assert.match(main, /\bid="board"/, 'the board region is not inside <main> beside it');
  });

  // The case above says THAT the region ships hidden. These say the reading is
  // sound in both directions — an extra attribute is not a failure, and a
  // missing `hidden` is. Only the pair tells a repaired assertion from a
  // deleted one, and the mutations are made on a copy of the markup so
  // ui/index.html is never touched.
  describe('reading that claim out of the markup (T-0527)', () => {
    const TAG = UI_HTML.match(/<section[^>]*\bid="attention"[^>]*>/)[0];

    it('an unrelated attribute on the region is not a failure', () => {
      const named = UI_HTML.replace(TAG, TAG.replace('>', ' aria-labelledby="attention-heading">'));
      const attrs = tagAttributes(named, 'section', 'attention');
      assert.ok('hidden' in attrs, 'adding an attribute lost the hidden this case is about');
      assert.strictEqual(attrs['aria-labelledby'], 'attention-heading');
    });

    it('and neither is `hidden` written first', () => {
      const reordered = UI_HTML.replace(TAG, '<section hidden class="attention" id="attention">');
      assert.ok('hidden' in tagAttributes(reordered, 'section', 'attention'));
    });

    it('but a region that ships visible is', () => {
      // The attribute is taken out by name, not by being last: writing this
      // mutation as /\s+hidden>/ would be the very defect T-0527 repaired, and
      // it would go quiet the day another attribute follows `hidden`.
      const shown = UI_HTML.replace(TAG, TAG.replace(/\shidden(?=[\s>])/, ''));
      assert.notStrictEqual(shown, UI_HTML, 'the mutation did not take, so this case proves nothing');
      assert.ok(!('hidden' in tagAttributes(shown, 'section', 'attention')), 'a visible region read as hidden');
    });

    it('and so is a region hidden by a class instead, which leaves it in the accessibility tree', () => {
      const classed = UI_HTML.replace(TAG, '<section class="attention hidden" id="attention">');
      const attrs = tagAttributes(classed, 'section', 'attention');
      assert.strictEqual(attrs.class, 'attention hidden');
      assert.ok(!('hidden' in attrs), 'the word inside a class value was read as the attribute');
    });

    it('and `aria-hidden` is not `hidden`', () => {
      const aria = UI_HTML.replace(TAG, '<section class="attention" id="attention" aria-hidden="true">');
      const attrs = tagAttributes(aria, 'section', 'attention');
      assert.strictEqual(attrs['aria-hidden'], 'true');
      assert.ok(!('hidden' in attrs), 'aria-hidden was read as hidden');
    });

    it('an element that is not there reads as absent rather than as bare', () => {
      assert.strictEqual(tagAttributes(UI_HTML, 'section', 'no-such-region'), null);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. grouping
// ---------------------------------------------------------------------------

describe('items are grouped by the group the server derived (T-0510)', () => {
  function viewOf(items, decisions = [], options = {}) {
    const { result } = run(
      `attentionViewHtml(${JSON.stringify(items)}, ${JSON.stringify(decisions)}, ${JSON.stringify(options)})`
    );
    return result;
  }

  function groupsIn(html) {
    return [...html.matchAll(/data-attention-group="([A-Z_]+)"/g)].map((m) => m[1]);
  }

  it('draws the four groups in a fixed order, every time, whatever the store holds', () => {
    const empty = groupsIn(viewOf([]));
    assert.deepStrictEqual(empty, ['NEEDS_DECISION', 'WORTH_REVIEWING', 'INFORMATIONAL', 'UNCATEGORISED']);
    const items = wireItems([
      envelopeItem({ item_id: 'i-1' }, { category: 'informational' }),
      envelopeItem({ item_id: 'i-2' }, { category: 'worth-reviewing' }),
    ]);
    assert.deepStrictEqual(groupsIn(viewOf(items)), [
      'NEEDS_DECISION',
      'WORTH_REVIEWING',
      'INFORMATIONAL',
      'UNCATEGORISED',
    ]);
  });

  it('an empty NEEDS DECISION is drawn empty, with a zero, rather than disappearing', () => {
    // No live item is needs-decision. An inbox whose most urgent section
    // vanishes when it is empty cannot be told from one that failed to load.
    // T-0517 (D.8) took the line of prose and the vertical space and kept both
    // of the things that carry that meaning: the heading and the zero.
    const html = viewOf(wireItems([envelopeItem({}, { category: 'informational' })]));
    // From the section's own opening tag, so its classes are inside the slice.
    const sectionOf = (group) => {
      const marker = html.indexOf(`data-attention-group="${group}"`);
      assert.ok(marker !== -1, `no ${group} section was drawn at all`);
      const open = html.lastIndexOf('<section', marker);
      return html.slice(open, html.indexOf('</section>', marker));
    };
    const section = sectionOf('NEEDS_DECISION');
    assert.match(section, /Needs decision/);
    assert.match(section, /<span class="count">0<\/span>/);
    // The heading and the count, and nothing else at all: no prose line, no
    // body, no card.
    assert.match(section, /class="attention-group[^"]* is-empty"/, 'the empty group is not marked as one, so nothing can reserve no space for it');
    assert.ok(!section.includes('attention-group-body'), 'an empty group drew a body to hold the cards it has none of');
    assert.ok(!/<div class="empty"/.test(section), 'the empty group drew a line of prose under its heading');
    // And the group that DOES hold something is not marked empty, so the class
    // above is a fact about this section and not a constant.
    assert.ok(!sectionOf('INFORMATIONAL').includes('is-empty'), 'a group holding an item was marked empty, so the mark is a constant');
  });

  it('an item whose category the board has never heard of is UNCATEGORISED, not INFORMATIONAL', () => {
    const items = wireItems([envelopeItem({}, { category: 'worth_reviewing' })]);
    assert.strictEqual(items[0].attention.group, 'UNCATEGORISED', 'the server no longer fails closed; this test proves nothing');
    const html = viewOf(items);
    const uncategorised = html.slice(html.indexOf('data-attention-group="UNCATEGORISED"'));
    assert.match(uncategorised, /attention-card/);
  });

  it('an item that declared no envelope at all still lands in a group and draws', () => {
    const items = wireItems([{ schema_version: SCHEMA_VERSION, producer: 'p', item_id: 'i', statement: 's' }]);
    assert.strictEqual(items[0].attention.declared, false);
    const html = viewOf(items);
    assert.match(html.slice(html.indexOf('data-attention-group="UNCATEGORISED"')), /attention-card/);
  });
});

// ---------------------------------------------------------------------------
// 3. the two hidden populations
// ---------------------------------------------------------------------------

describe('suppressed items and superseded revisions are kept, and shown only when asked for (T-0510)', () => {
  function population() {
    const items = wireItems([
      envelopeItem({ item_id: 'shown', statement: 'the shown one' }, { category: 'informational' }),
      envelopeItem({ item_id: 'quiet', statement: 'the suppressed one' }, { category: 'suppressed' }),
      envelopeItem({ item_id: 'old', statement: 'the superseded one' }, { category: 'informational' }),
      envelopeItem({ item_id: 'old', statement: 'the later revision' }, { category: 'informational' }),
    ]);
    assert.strictEqual(items.length, 4);
    assert.strictEqual(items[1].attention.group, 'SUPPRESSED');
    assert.strictEqual(items[2].current, false);
    return items;
  }

  // The card is named by its STATEMENT since T-0517 took the raw item id off
  // it (D.6): what identifies a card to a person reading the inbox is what it
  // says happened, and the id is in the detail.
  function cardStatements(html) {
    return [...html.matchAll(/<span class="attention-card-statement">([^<]*)<\/span>/g)].map((m) => m[1]);
  }

  it('by default neither is drawn, and nothing says the store holds fewer items than it does', () => {
    const items = population();
    const { result } = run(`attentionViewHtml(${JSON.stringify(items)}, [], {})`);
    const drawn = cardStatements(result);
    assert.deepStrictEqual(
      drawn.sort(),
      ['the later revision', 'the shown one'],
      'the default drawing is not the current, unsuppressed population'
    );
    // The item filed twice appears once: the current revision, not the superseded one.
    assert.strictEqual((result.match(/item-revision-flag/g) || []).length, 0);
    assert.ok(!result.includes('data-attention-group="SUPPRESSED"'), 'the suppressed section is drawn when nothing asked for it');
  });

  it('with the toggle on, both appear, each carrying a marker naming which population it is from', () => {
    const items = population();
    const { result } = run(`attentionViewHtml(${JSON.stringify(items)}, [], { showHidden: true })`);
    assert.strictEqual(cardStatements(result).length, 4, 'the toggle did not reveal both hidden populations');
    assert.match(result, /data-attention-group="SUPPRESSED"/);
    assert.match(result, /<span class="attention-suppressed-flag"[^>]*>suppressed<\/span>/);
    assert.match(result, /<span class="item-revision-flag"[^>]*>superseded<\/span>/);
  });

  it('the toggle is a checkbox, off on load, and it only changes the drawing', async () => {
    const { result } = await runAsync(
      inView(`
        var host = document.getElementById('attention');
        var before = host.innerHTML;
        var cached = externalItemsCache.length;
        attentionShowHidden = true;
        renderAttention();
        var after = host.innerHTML;
        return JSON.stringify({
          offByDefault: before.indexOf('data-attention-show-hidden>') !== -1,
          hiddenBefore: (before.match(/data-attention-index=/g) || []).length,
          hiddenAfter: (after.match(/data-attention-index=/g) || []).length,
          cachedBefore: cached,
          cachedAfter: externalItemsCache.length
        });
      `),
      { items: population() }
    );
    const out = JSON.parse(result);
    assert.ok(out.offByDefault, 'the diagnostic toggle was drawn already checked');
    assert.strictEqual(out.hiddenBefore, 2);
    assert.strictEqual(out.hiddenAfter, 4);
    assert.strictEqual(out.cachedBefore, 4, 'the data held fewer items than the store answered');
    assert.strictEqual(out.cachedAfter, out.cachedBefore, 'the toggle changed the data instead of the drawing');
  });
});

// ---------------------------------------------------------------------------
// 4. the card
// ---------------------------------------------------------------------------

describe('the card says what is needed at a glance and no more (T-0510, T-0517)', () => {
  it('the fully-populated fixture draws every part, and no raw payload', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const { result } = run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`);
    assert.match(result, /<span class="attention-card-source">Tidewater Survey Network/);
    assert.match(result, /attention-card-statement/);
    assert.match(result, /attention-why/);
    assert.match(result, /attention-recommendation/);
    assert.match(result, /confidence: high/);
    assert.match(result, /<span class="item-received">/);
    assert.match(result, /attention-trust-cue/);
    assert.match(result, /2 uncertainty/);
    assert.match(result, /3 limitations/);
    assert.match(result, /no decision yet/);
    // The card is a button, so the keyboard reaches it without anything extra.
    assert.match(result, /^<button type="button" class="attention-card"/);
    // And no payload dump anywhere on it.
    assert.ok(!result.includes('<pre'), 'the card drew a <pre> — a producer block can now become the card');
    assert.ok(!result.includes('item-json'));
    assert.ok(!result.includes('occupied_at'), 'a context key reached the card');
  });

  // ---- T-0517: the order, and what left the card -------------------------
  // D.6 fixes the order a card is read in. Every assertion below fails
  // against the card as it stood before this change.

  /** Where each of the seven parts starts, so their ORDER can be asserted. */
  function orderOf(html) {
    const at = (needle) => html.indexOf(needle);
    return {
      source: at('attention-card-source'),
      statement: at('attention-card-statement'),
      why: at('attention-why'),
      recommendation: at('attention-recommendation'),
      cue: at('attention-card-cue'),
      age: at('item-received'),
      decision: at('attention-decision-badge'),
    };
  }

  it("draws the seven parts in D.6's order: source, statement, why, recommendation, cue, age, decision", () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const { result } = run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`);
    const at = orderOf(result);
    for (const [name, offset] of Object.entries(at)) {
      assert.ok(offset !== -1, `the card drew no ${name} for a fixture that supplies one`);
    }
    const order = Object.entries(at)
      .sort((a, b) => a[1] - b[1])
      .map(([k]) => k);
    assert.deepStrictEqual(order, ['source', 'statement', 'why', 'recommendation', 'cue', 'age', 'decision']);
  });

  it("the source is the producer's label when it sent one, VERBATIM and never derived", () => {
    // Exact string equality, so a later "improvement" that title-cases a
    // producer id or de-hyphenates it goes red rather than looking nicer (D.5).
    const labelled = wireItems([buildFullEnvelopeItem()])[0];
    const bare = wireItems([buildSparseEnvelopeItem()])[0];
    assert.strictEqual(labelled.attention.source_label, 'Tidewater Survey Network');
    assert.strictEqual(bare.attention.source_label, '', 'the sparse fixture began sending a label; it is the bare-producer case');
    const a = run(`attentionCardHtml(${JSON.stringify(labelled)}, 0, [])`).result;
    const b = run(`attentionCardHtml(${JSON.stringify(bare)}, 0, [])`).result;
    assert.match(a, /<span class="attention-card-source">Tidewater Survey Network<\/span>/);
    // The producer that sent no label reads as its own string and nothing
    // else: not "Longmoor Restoration Office", not "longmoor restoration office".
    assert.match(b, /<span class="attention-card-source">longmoor-restoration-office<\/span>/);
    assert.ok(!b.includes('Longmoor'), 'the board derived a friendlier name from a producer id');
    // And the labelled one does not ALSO carry the raw producer string.
    assert.ok(!a.includes('tidewater-survey-net'), 'the card drew both the label and the producer string');
  });

  it('the item id is not on the compact card, and nothing was deleted to get it off', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const { result } = run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`);
    assert.strictEqual(item.item_id, 'mkr-2026-09-03-0114', 'the fixture no longer carries the id this asserts about');
    assert.ok(!result.includes(item.item_id), 'the raw item id is still on the compact card');
    assert.ok(!result.includes('item-id'), 'the card still draws the item-id element');
    // It moved rather than went: the detail draws it out of the same record.
    const detail = run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
    assert.ok(detail.includes(item.item_id), 'the id is on neither surface, so it was deleted rather than moved');
  });

  it('carries no group chip: the heading above the card already says the word', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const { result } = run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`);
    assert.ok(!result.includes('attention-group-chip'), 'the card restates its own group');
    assert.ok(!result.includes('Needs decision'), 'the group label is on the card');
    // The whole view says it once, above the cards, and not once per card.
    const view = run(`attentionViewHtml(${JSON.stringify(wireItems([buildFullEnvelopeItem()]))}, [], {})`).result;
    assert.strictEqual((view.match(/Needs decision/g) || []).length, 1, 'the group is named more than once');
  });

  it("the recommendation is marked as the producer's suggestion, not as an instruction", () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const { result } = run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`);
    assert.match(result, /<span class="attention-reco-label">the producer suggests:<\/span>/);
    assert.ok(
      result.indexOf('attention-reco-label') < result.indexOf(item.attention.recommendation),
      'the suggestion is stated before it is qualified as one'
    );
  });

  it("the why wraps to a bounded number of lines instead of being clipped to one", () => {
    const css = UI_HTML.slice(UI_HTML.indexOf('.attention-why {'), UI_HTML.indexOf('.attention-recommendation {'));
    assert.ok(css.length > 0, 'the .attention-why rule moved; this check would then prove nothing');
    assert.ok(!/white-space:\s*nowrap/.test(css), 'the reason is still clipped to a single line');
    assert.ok(!/text-overflow:\s*ellipsis/.test(css), 'the reason is still ellipsised rather than wrapped');
    const clamp = /-webkit-line-clamp:\s*(\d+)/.exec(css);
    assert.ok(clamp, 'the reason now wraps without a bound, so a long one can become the card');
    assert.ok(Number(clamp[1]) >= 2 && Number(clamp[1]) <= 5, `expected a small bound; saw ${clamp[1]}`);
  });

  it('the confidence string is carried verbatim onto the card, and nothing grades it', () => {
    const base = buildFullEnvelopeItem();
    const item = wireItems([
      buildFullEnvelopeItem({ context: { ...base.context, confidence: 'high, but only for the two occupied twice' } }),
    ])[0];
    const { result } = run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`);
    assert.ok(
      result.includes('confidence: high, but only for the two occupied twice'),
      "the producer's own words were rewritten on the way to the card"
    );
    assert.ok(!/%/.test(result), 'a percentage reached the card');
    assert.ok(!/width:/.test(result), 'a bar reached the card');
  });

  it('the counts are counts: the content they count is nowhere on the card', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const { result } = run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`);
    for (const line of item.attention.uncertainty.concat(item.attention.limitations)) {
      assert.ok(!result.includes(line), 'the card drew the content of a count');
    }
  });

  it('the decision badge shows the current decision, and says so plainly when there is none', () => {
    const item = wireItems([envelopeItem({ item_id: 'an-item' }, { category: 'informational' })])[0];
    const none = run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`).result;
    assert.match(none, /attention-decision-badge none/);
    const decided = run(
      `attentionCardHtml(${JSON.stringify(item)}, 0, ${JSON.stringify([decisionRecord({ type: 'reject', actor: 'Ines' })])})`
    ).result;
    assert.match(decided, /attention-decision-badge type-reject/);
    assert.match(decided, /Reject/);
    assert.match(decided, /Ines/);
  });
});

// ---------------------------------------------------------------------------
// 4b. density: the inbox expresses scarcity (T-0517, D.7 and D.8)
// ---------------------------------------------------------------------------

describe('one decision does not read like twenty notices (T-0517)', () => {
  /**
   * The scarcity population, through the real store: ONE item that needs a
   * decision and twenty that do not. This is the shape the card was filed
   * against, and the shape the capture was taken of.
   */
  function scarcity(informationalCount = 20) {
    const payloads = [buildFullEnvelopeItem()];
    for (let i = 1; i <= informationalCount; i++) {
      payloads.push(
        envelopeItem({ producer: `relay-${i}`, item_id: `inf-${i}`, statement: `batch ${i} was filed` }, { category: 'informational' })
      );
    }
    return wireItems(payloads);
  }

  function viewOf(items, options = {}) {
    return run(`attentionViewHtml(${JSON.stringify(items)}, [], ${JSON.stringify(options)})`).result;
  }

  /** The <section> for one group, from its own opening tag to its close. */
  function sectionOf(html, group) {
    const marker = html.indexOf(`data-attention-group="${group}"`);
    assert.ok(marker !== -1, `no ${group} section was drawn`);
    return html.slice(html.lastIndexOf('<section', marker), html.indexOf('</section>', marker));
  }

  it('gives the three populations three different weights, keyed on the group the SERVER derived', () => {
    const html = viewOf(scarcity());
    // Every tone is a fact about one group, and the four are not all the same
    // — the defect this card was filed for was that they were.
    const tones = {};
    for (const group of ['NEEDS_DECISION', 'WORTH_REVIEWING', 'INFORMATIONAL', 'UNCATEGORISED']) {
      const tone = /class="attention-group tone-([a-z]+)/.exec(sectionOf(html, group));
      assert.ok(tone, `${group} carries no tone at all`);
      tones[group] = tone[1];
    }
    assert.strictEqual(tones.NEEDS_DECISION, 'primary');
    assert.strictEqual(tones.INFORMATIONAL, 'quiet');
    assert.strictEqual(tones.WORTH_REVIEWING, 'secondary');
    assert.strictEqual(tones.UNCATEGORISED, 'secondary');
    assert.strictEqual(new Set(Object.values(tones)).size, 3, 'the four groups do not carry three distinct weights');
  });

  it('folds INFORMATIONAL by default, folds nothing else, and keeps the count visible while it is folded', () => {
    const html = viewOf(scarcity());
    const informational = sectionOf(html, 'INFORMATIONAL');
    assert.match(informational, /<details class="attention-fold" data-attention-fold="INFORMATIONAL">/);
    assert.ok(!/<details class="attention-fold"[^>]*\sopen/.test(informational), 'the folded group was drawn already open');
    // The count is on the summary, so it is visible in the folded state. The
    // name inside it is an <h3> since T-0520: the other three groups were
    // headings and this one was not, so a heading list skipped the section that
    // usually holds most of the items.
    assert.match(
      informational,
      /<summary class="attention-group-head"><h3>Informational <span class="count">20<\/span><\/h3><\/summary>/
    );
    // And nothing else folds: a person is not asked to open the section that
    // needs them.
    for (const group of ['NEEDS_DECISION', 'WORTH_REVIEWING', 'UNCATEGORISED']) {
      assert.ok(!sectionOf(html, group).includes('<details'), `${group} was folded`);
    }
  });

  it('folding deletes nothing: all twenty cards are in the markup, reachable by opening it', () => {
    const items = scarcity();
    const html = viewOf(items);
    const cards = (html.match(/data-attention-index=/g) || []).length;
    assert.strictEqual(cards, 21, 'the fold removed cards instead of de-emphasising them');
    for (let i = 1; i <= 20; i++) {
      assert.ok(html.includes(`batch ${i} was filed`), `the statement of informational item ${i} is not in the markup`);
    }
  });

  it('the fold remembers its state for the SESSION, and a reload forgets it', async () => {
    const items = scarcity();
    // Within one page: opening it and redrawing keeps it open.
    const { result } = await runAsync(
      inView(`
        var host = document.getElementById('attention');
        var closedOnArrival = host.innerHTML.indexOf('data-attention-fold="INFORMATIONAL" open') === -1;
        // What the person's click does, in the two steps a browser does them:
        // the element opens, and the page records that it did.
        var fold = host.querySelector('[data-attention-fold]');
        fold.open = true;
        fold.dispatch('toggle');
        var remembered = attentionInformationalOpen;
        renderAttention();
        var openAfterRedraw = host.innerHTML.indexOf('data-attention-fold="INFORMATIONAL" open') !== -1;
        // And closing it again is remembered just as well.
        fold.open = false;
        fold.dispatch('toggle');
        renderAttention();
        var closedAgain = host.innerHTML.indexOf('data-attention-fold="INFORMATIONAL" open') === -1;
        return JSON.stringify({
          closedOnArrival: closedOnArrival,
          remembered: remembered,
          openAfterRedraw: openAfterRedraw,
          closedAgain: closedAgain
        });
      `),
      { items }
    );
    assert.deepStrictEqual(JSON.parse(result), {
      closedOnArrival: true,
      remembered: true,
      openAfterRedraw: true,
      closedAgain: true,
    });

    // A RELOAD is a new page, and this state is a module-level `let` and not
    // localStorage: a section somebody folded once does not stay folded for
    // a person who does not remember folding it.
    const fresh = await runAsync(inView(`return JSON.stringify(attentionInformationalOpen);`), { items });
    assert.strictEqual(JSON.parse(fresh.result), false, 'the fold state outlived the page that recorded it');
  });

  it('the fold state is not written to localStorage by anything in this file', () => {
    const src = stripProse(attentionSectionSource());
    assert.ok(!/localStorage[^;]*[Ff]old/.test(src), 'the fold reached localStorage');
    assert.ok(!/attentionInformationalOpen[^;\n]*localStorage/.test(src));
    // The only localStorage key this surface owns is the decision actor's.
    assert.ok(/attentionInformationalOpen/.test(src), 'the session state is gone; this check would then prove nothing');
  });

  it('the diagnostic toggle is after the content, not in the first reading position', () => {
    const html = viewOf(scarcity());
    const toggle = html.indexOf('data-attention-show-hidden');
    assert.ok(toggle !== -1, 'the diagnostic toggle is gone rather than moved');
    assert.ok(toggle > html.lastIndexOf('data-attention-group='), 'the diagnostic toggle still sits above the groups');
    assert.ok(toggle > html.indexOf('data-attention-index='), 'the diagnostic toggle still comes before the first card');
  });

  it('the toggle still works from where it now is', async () => {
    const items = wireItems([
      envelopeItem({ item_id: 'shown', statement: 'the shown one' }, { category: 'informational' }),
      envelopeItem({ item_id: 'quiet', statement: 'the suppressed one' }, { category: 'suppressed' }),
    ]);
    const { result } = await runAsync(
      inView(`
        var host = document.getElementById('attention');
        var before = (host.innerHTML.match(/data-attention-index=/g) || []).length;
        var box = host.querySelector('[data-attention-show-hidden]');
        box.checked = true;
        box.dispatch('change');
        var after = (host.innerHTML.match(/data-attention-index=/g) || []).length;
        return JSON.stringify({ before: before, after: after, flag: attentionShowHidden });
      `),
      { items }
    );
    assert.deepStrictEqual(JSON.parse(result), { before: 1, after: 2, flag: true });
  });

  it("the nav's needs-decision count still matches the inbox after the grouping changed", async () => {
    // attentionShownEntries() is the function this card reworked the callers
    // of, and the nav count is built on it (T-0514, D.3). A nav that says 3
    // while the inbox shows 2 is worse than either defect on its own — so the
    // count and the grouping are asserted in ONE test, against one population.
    const items = wireItems([
      buildFullEnvelopeItem(),
      envelopeItem({ item_id: 'other-decision', statement: 'a second decision' }, { category: 'needs-decision' }),
      envelopeItem({ item_id: 'gone', statement: 'a suppressed decision' }, { category: 'suppressed' }),
      envelopeItem({ item_id: 'dup', statement: 'an old revision' }, { category: 'needs-decision' }),
      envelopeItem({ item_id: 'dup', statement: 'the current revision' }, { category: 'informational' }),
      envelopeItem({ item_id: 'note', statement: 'a notice' }, { category: 'informational' }),
    ]);
    const { result } = await runAsync(
      inView(`
        var host = document.getElementById('attention');
        var section = host.innerHTML.slice(
          host.innerHTML.indexOf('data-attention-group="NEEDS_DECISION"'),
          host.innerHTML.indexOf('data-attention-group="WORTH_REVIEWING"')
        );
        return JSON.stringify({
          navCount: attentionNeedsDecisionCount(),
          headingCount: section.split('<span class="count">')[1].split('<')[0],
          cardsDrawn: (section.match(/data-attention-index=/g) || []).length
        });
      `),
      { items }
    );
    const out = JSON.parse(result);
    // Two: the fixture and 'other-decision'. The suppressed one and the
    // superseded revision are in neither the count nor the section.
    assert.strictEqual(out.navCount, 2);
    assert.strictEqual(out.headingCount, '2', 'the heading and the nav disagree about what needs a decision');
    assert.strictEqual(out.cardsDrawn, 2, 'the section drew a different number of cards than it counted');
  });

  it('draws no category anywhere, and holds no table that could turn one into a group', () => {
    // The two hyphenated categories are unambiguous — no dictionary entry and
    // no class name spells them — so they must be absent from the WHOLE file.
    for (const category of ['needs-decision', 'worth-reviewing']) {
      assert.ok(!UI_HTML.includes(category), `the category "${category}" appears in ui/index.html`);
    }
    // The other two are also ordinary words a person reads: `informational` is
    // a group's own label and `suppressed` is the flag on a hidden record, and
    // both are in the three dictionaries as translated text. What may not
    // happen is either of them being used as a CATEGORY in the code, so they
    // are checked against the script's attention section, where a table would
    // have to live.
    const src = stripProse(attentionSectionSource());
    for (const category of ['informational', 'suppressed']) {
      assert.ok(!src.includes(`'${category}'`), `the category "${category}" is a string literal in the attention section`);
      assert.ok(!src.includes(`"${category}"`), `the category "${category}" is a string literal in the attention section`);
    }
    // Not vacuous: the GROUPS the server derived are spelled here, and they
    // are what everything keys on.
    assert.ok(src.includes("'NEEDS_DECISION'") && src.includes("'INFORMATIONAL'"));
    const html = viewOf(scarcity(2));
    for (const category of ['needs-decision', 'worth-reviewing']) {
      assert.ok(!html.includes(category), `the drawn inbox carries the raw category "${category}"`);
    }
  });
});

// ---------------------------------------------------------------------------
// 4c. the sparse producer draws nothing it was not given (T-0517)
// ---------------------------------------------------------------------------

describe('absence stays absent on the compact card (T-0517, D.14)', () => {
  // Asserted PER ABSENT KEY rather than once for all of them: a single check
  // that "the card is short" would pass while one key quietly drew a dash.
  const ABSENT = [
    ['why', 'attention-why'],
    ['recommendation', 'attention-recommendation'],
    ['recommendation label', 'attention-reco-label'],
    ['confidence', 'attention-confidence'],
    ['uncertainty count', 'uncertainty'],
    ['limitations count', 'limitations'],
  ];

  function sparseCard() {
    const item = wireItems([buildSparseEnvelopeItem()])[0];
    return { item, html: run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`).result };
  }

  for (const [name, marker] of ABSENT) {
    it(`draws no ${name} for the producer that sent none`, () => {
      const { item, html } = sparseCard();
      assert.ok(!html.includes(marker), `the card drew a ${name} for an item with none`);
      // Not vacuous: the fixture really does lack it, and the FULL fixture
      // really does draw it through the same function.
      const full = run(`attentionCardHtml(${JSON.stringify(wireItems([buildFullEnvelopeItem()])[0])}, 0, [])`).result;
      assert.ok(full.includes(marker), `${name} is drawn for nobody, so its absence proves nothing`);
      assert.ok(item.attention.declared, 'the sparse fixture stopped declaring an envelope');
    });
  }

  it('draws no placeholder, no dash and no empty element in place of any of them', () => {
    const { html } = sparseCard();
    assert.ok(!html.includes('class="empty">—'), 'a placeholder dash reached a card with nothing to place');
    assert.ok(!/<span class="[^"]*"><\/span>/.test(html), 'the card drew an empty element for something it was not given');
    // What it DOES draw: the producer verbatim, the statement, the trust cue
    // its five evidence entries fill, the age, and the decision state.
    assert.match(html, /longmoor-restoration-office/);
    assert.match(html, /the second restoration phase closed/);
    assert.match(html, /attention-trust-cue/);
    assert.match(html, /no decision yet/);
  });

  it('the card path cannot reach itemValueHtml()\'s <pre> branch, whatever the producer nests', () => {
    const deep = { level: 1, next: { level: 2, next: { level: 3, rows: [1, 2, 3], of: { it: 'all' } } } };
    const item = wireItems([
      envelopeItem({ item_id: 'nested', statement: 'a deep block arrived' }, { category: 'informational', block: deep }),
    ])[0];
    const html = run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`).result;
    assert.ok(!html.includes('<pre'), 'a producer block became the card');
    assert.ok(!html.includes('item-json'));
    assert.ok(!html.includes('level'), 'a context key reached the card');
    // And the detail, which this card does not own, still shows every key of it.
    const detail = run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
    assert.ok(detail.includes('level'), 'the block is on neither surface, so it was dropped rather than kept off the card');
  });
});

// ---------------------------------------------------------------------------
// 4d. the trust cue: what the evidence RESTS ON, never one number over it
// ---------------------------------------------------------------------------
//
// Track section 2 defect 8, and the half of it that mattered: no trust CLASS
// was visible on the card at all. "3 evidence" counted a model's inference and
// an observed commit as one unit each, so an item resting entirely on
// AI_INFERRED and one resting on a git commit drew the identical cue — the
// mildest form of the flattening section 7.2 forbids.

/** Every trust chip the card drew: its css class, its WORD, and its count. */
const CARD_CHIP_RE =
  /<span class="attention-trust-chip (trust-[\w-]+)"[^>]*>([^<]*)<span class="attention-trust-n">(\d+)<\/span><\/span>/g;

function chipsOf(html) {
  return [...html.matchAll(CARD_CHIP_RE)].map((m) => [m[1], m[2], Number(m[3])]);
}

function cardOf(item) {
  return run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`).result;
}

/** The cue as a person reads it: the tags taken out, so nothing rests on them. */
function cueTextOf(html) {
  const m = html.match(/<span class="attention-card-cue">([\s\S]*?)<\/span>\s*<span class="attention-card-foot">/);
  return m ? m[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim() : '';
}

/** An item whose evidence is `n` entries of ONE type, through the real store. */
function ofType(type, n, over = {}) {
  return wireItems([
    envelopeItem(
      {
        item_id: `only-${type}`,
        evidence: Array.from({ length: n }, (_, i) => ({ type, ref: `ref-${i}` })),
        ...over,
      },
      { category: 'needs-decision' }
    ),
  ])[0];
}

describe('the card says what an item rests on, class by class (T-0519)', () => {
  // THE FLATTENING TEST. This is the card's centre: a cue that reduces several
  // classes to one number has reintroduced the defect in a new font, and this
  // is what goes red when it does.
  it('two items with equally many entries but different classes do not draw the same cue', () => {
    const inferred = ofType('ai', 3);
    const observed = ofType('session', 3);
    // The premise, read off the SERVER's derivation rather than assumed: the
    // two really are equal in count and different in class, or the rest of this
    // test would be about nothing.
    assert.strictEqual(inferred.evidence.length, observed.evidence.length, 'the two items no longer carry the same number of entries');
    assert.deepStrictEqual(inferred.evidence.map((e) => e.class), ['AI_INFERRED', 'AI_INFERRED', 'AI_INFERRED']);
    assert.deepStrictEqual(observed.evidence.map((e) => e.class), ['OBSERVED', 'OBSERVED', 'OBSERVED']);

    const a = cardOf(inferred);
    const b = cardOf(observed);
    assert.deepStrictEqual(chipsOf(a), [['trust-ai', 'Model-inferred', 3]]);
    assert.deepStrictEqual(chipsOf(b), [['trust-observed', 'Observed', 3]]);
    assert.notStrictEqual(cueTextOf(a), cueTextOf(b), 'three inferences and three observations drew the same cue');
    // And neither card says the thing the old cue said: a total over the
    // classes is exactly what was removed.
    for (const html of [a, b]) {
      assert.ok(!/\b3 evidence\b/.test(html), 'the card still counts every class as one unit');
    }
  });

  it('the classes are told apart by their WORDS, not only by their colour (D.13)', () => {
    // The css class is discarded here on purpose. What is asserted is the text
    // a person reads, so a change that kept four hues and gave them one word
    // goes red.
    const words = ['report', 'session', 'ai', 'condition-survey'].map((type) => {
      const chips = chipsOf(cardOf(ofType(type, 1)));
      assert.strictEqual(chips.length, 1, `an item of one type drew ${chips.length} chips`);
      assert.ok(chips[0][1].trim().length > 0, `the ${type} chip carries no word at all`);
      return chips[0][1];
    });
    assert.strictEqual(new Set(words).size, 4, `two classes read the same way: ${words.join(', ')}`);
    // And no chip carries a mark that reads as a tick (section 7.2): an
    // AI_INFERRED entry must not be presented as something checked off.
    for (const type of ['ai', 'report', 'session']) {
      assert.ok(!/[✓✔☑√]/.test(cardOf(ofType(type, 1))), 'a tick was drawn beside a trust class');
    }
  });

  it('an evidence type this build has never seen reaches the card as UNKNOWN, never as observed', () => {
    const item = wireItems([buildSparseEnvelopeItem()])[0];
    // The premise from the server: two of the five are of a type it has no
    // class for. If the fixture ever stops carrying one, this says so.
    assert.deepStrictEqual(item.evidence.map((e) => e.class), ['REPORTED', 'OBSERVED', 'UNKNOWN', 'UNKNOWN', 'REPORTED']);
    assert.deepStrictEqual(chipsOf(cardOf(item)), [
      ['trust-reported', 'Reported', 2],
      ['trust-observed', 'Observed', 1],
      ['trust-unknown', 'Unknown type', 2],
    ]);
    // A type invented here, which no fixture and no build has ever seen.
    const invented = ofType('telemetry-relay', 2);
    assert.deepStrictEqual(invented.evidence.map((e) => e.class), ['UNKNOWN', 'UNKNOWN']);
    assert.deepStrictEqual(chipsOf(cardOf(invented)), [['trust-unknown', 'Unknown type', 2]]);
  });

  it('a class string the page has never heard of counts as UNKNOWN, never as the nearest real one', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const corrupted = JSON.parse(JSON.stringify(item));
    corrupted.evidence = [
      { type: 'a', ref: 'r1', at: '', class: 'MEASURED', foreign: [] },
      { type: 'b', ref: 'r2', at: '', class: 'observed', foreign: [] },
      { type: 'c', ref: 'r3', at: '', class: '', foreign: [] },
    ];
    // All three fail closed to ONE UNKNOWN rather than to three spellings of
    // it, which would make an unrecognised class look like a smaller share of
    // the evidence than it is.
    assert.deepStrictEqual(chipsOf(cardOf(corrupted)), [['trust-unknown', 'Unknown type', 3]]);
    const html = cardOf(corrupted);
    assert.ok(!/trust-(reported|observed|ai)\b/.test(html), 'a corrupted class drew a real, stronger one');
    assert.ok(!html.includes('MEASURED'), 'a class the page did not derive reached the card as text');
  });

  it('the chip follows the class the SERVER derived, not the type sitting beside it', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const relabelled = JSON.parse(JSON.stringify(item));
    for (const e of relabelled.evidence) e.class = 'OBSERVED';
    // The types are left exactly as they were. A page holding a type table of
    // its own would draw REPORTED / OBSERVED / AI_INFERRED from them, and this
    // would go red — which is what makes it a check rather than a restatement
    // of the implementation.
    assert.deepStrictEqual(relabelled.evidence.map((e) => e.type), ['report', 'session', 'ai']);
    assert.deepStrictEqual(chipsOf(cardOf(relabelled)), [['trust-observed', 'Observed', 3]]);
  });

  it('ui/index.html names no evidence TYPE at all, so it can hold no type-to-class table', () => {
    // The type list is read from server/parser.js rather than written out here,
    // so a type added there is covered without editing this.
    const src = stripProse(UI_SRC);
    for (const type of EVIDENCE_TYPES) {
      assert.ok(!src.includes(`'${type}'`), `the page names the evidence type "${type}" as a literal`);
      assert.ok(!src.includes(`"${type}"`), `the page names the evidence type "${type}" as a literal`);
    }
    assert.ok(!src.includes('EVIDENCE_CLASSES'), 'the page holds a second copy of the type table');
    // What it does hold is keyed by CLASS, which is a different thing and is
    // what the server already computed. Checked, so the above is not vacuous.
    for (const cls of ['REPORTED', 'OBSERVED', 'AI_INFERRED', 'UNKNOWN']) {
      assert.ok(src.includes(cls), `the page no longer knows the class ${cls}`);
    }
  });

  it('an item with no evidence draws no trust cue at all — not a zero, not an empty chip', () => {
    // It still has a confidence, so the cue ROW is drawn: what is checked is
    // that the trust part of it is absent, not that the whole cue vanished.
    const item = wireItems([envelopeItem({ item_id: 'no-ev', evidence: [] }, { category: 'informational', confidence: 'low' })])[0];
    assert.strictEqual(item.evidence.length, 0);
    const html = cardOf(item);
    assert.match(html, /attention-card-cue/, 'the cue row itself went missing, so this proves nothing');
    assert.ok(!html.includes('attention-trust-cue'), 'an empty trust cue container was drawn');
    assert.ok(!html.includes('attention-trust-chip'), 'a chip was drawn for an item with nothing to put in one');
    assert.ok(!/>0</.test(html), 'a zero was drawn where there was nothing to count');
    // Not vacuous: the same function draws both for an item that has evidence.
    const full = cardOf(wireItems([buildFullEnvelopeItem()])[0]);
    assert.ok(full.includes('attention-trust-cue') && full.includes('attention-trust-chip'));
  });

  it("the producer's confidence is verbatim, and is not part of the trust cue (D.12)", () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    assert.strictEqual(item.attention.confidence, 'high', 'the fixture stopped sending a confidence');
    const html = cardOf(item);
    assert.match(html, /<span class="attention-confidence">confidence: high<\/span>/);
    assert.ok(!/%|<meter|<progress|width:\s*\d/.test(html), 'the confidence was drawn as a graded scale');

    // The trust cue container matches only if its content is chips and nothing
    // else — so a confidence or a qualifier moved inside it fails to match at
    // all, rather than merely reading oddly.
    const container = html.match(
      /<span class="attention-trust-cue">((?:<span class="attention-trust-chip[\s\S]*?<\/span><\/span>)+)<\/span>/
    );
    assert.ok(container, 'the trust cue holds something other than trust chips');
    assert.ok(!container[1].includes('confidence'), 'a producer self-report sits inside the trust cue');
    assert.ok(!container[1].includes('attention-qualifier'), 'a qualifier count sits inside the trust cue');

    // And the two are not even adjacent: the qualifiers sit between them.
    assert.ok(html.indexOf('attention-trust-cue') < html.indexOf('attention-qualifier'));
    assert.ok(html.indexOf('attention-qualifier') < html.indexOf('attention-confidence'));

    // Nothing that builds the trust cue reads the confidence at all.
    for (const fn of ['attentionTrustCounts', 'attentionTrustChipHtml', 'attentionTrustCueHtml']) {
      assert.ok(!functionSource(fn).includes('confidence'), `${fn} reads the producer's confidence`);
    }
  });

  it('uncertainty and limitations stay two counts and are never added together', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    assert.deepStrictEqual([item.attention.uncertainty.length, item.attention.limitations.length], [2, 3]);
    const quals = (html) => [...html.matchAll(/<span class="attention-qualifier">([^<]*)<\/span>/g)].map((m) => m[1]);
    const html = cardOf(item);
    assert.deepStrictEqual(quals(html), ['2 uncertainty', '3 limitations']);
    assert.ok(!/\b5 (uncertaint|limitation)/.test(html), 'the two lists were summed into one count');
    // One of the two alone draws only itself, so the pair is not a fixed shape.
    const only = wireItems([envelopeItem({ item_id: 'one-list' }, { category: 'informational', limitations: ['the sample is one week long'] })])[0];
    assert.deepStrictEqual(quals(cardOf(only)), ['1 limitations']);
  });
});

// ---------------------------------------------------------------------------
// 5. the detail
// ---------------------------------------------------------------------------

describe('the detail draws its sections in order, and hides nothing that matters (T-0510, T-0518)', () => {
  function detailOfFull() {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    return run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
  }

  // D.9's order, spelled once. Everything from `Your decision` down is what a
  // person reaches for when they have a particular question; everything above
  // it is what they need in order to answer the one the inbox asked them.
  const D9_ORDER = [
    'What happened',
    'Why this needs your attention',
    'What changed',
    'Recommendation',
    'Uncertainty and limitations',
    'Your decision',
    'Evidence',
    'Provenance / trust',
    'Source',
    'Technical details',
    'Raw payload',
  ];

  it("the sections appear in D.9's order, exactly", () => {
    const html = detailOfFull();
    let at = -1;
    for (const heading of D9_ORDER) {
      const next = html.indexOf(heading, at + 1);
      assert.ok(next > at, `"${heading}" is missing or out of order`);
      at = next;
    }
    // And the section that used to sit between the reader and the decision is
    // gone by name as well as by position (T-0518 defect 6).
    assert.ok(!html.includes('>Context<'), 'the CONTEXT dump is still a section of its own');
  });

  it('the decision comes before every disclosure, and nothing a person must read is inside one', () => {
    const html = detailOfFull();
    const decisionAt = html.indexOf('attention-decision-block');
    assert.ok(decisionAt !== -1, 'the decision block is gone');
    assert.ok(decisionAt < html.indexOf('<details'), 'a disclosure is drawn above the decision');
    const primary = html.slice(0, decisionAt);
    assert.ok(!primary.includes('<details'), 'part of what a person must read to decide is behind a disclosure');
    for (const heading of ['What happened', 'Why this needs your attention', 'What changed', 'Recommendation', 'Uncertainty and limitations']) {
      assert.ok(primary.includes(heading), `"${heading}" is not above the decision`);
    }
  });

  it('uncertainty and limitations are two labelled lists, both visible without a click', () => {
    const html = detailOfFull();
    const block = html.slice(html.indexOf('Uncertainty and limitations'), html.indexOf('attention-decision-block'));
    assert.match(block, /<div class="attention-list-label">Uncertainty<\/div>/);
    assert.match(block, /<div class="attention-list-label">Limitations<\/div>/);
    assert.strictEqual((block.match(/<li>/g) || []).length, 5, 'two uncertainties and three limitations should be five items');
    assert.ok(!block.includes('<details'), 'uncertainty was put behind a disclosure');
  });

  it('an item carrying only one of the two lists draws only that one', () => {
    const item = wireItems([
      envelopeItem({}, { category: 'informational', limitations: ['the sample is one week long'] }),
    ])[0];
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
    assert.match(html, /Limitations/);
    assert.ok(!html.includes('<div class="attention-list-label">Uncertainty</div>'), 'an absent list was drawn anyway');
  });

  it('the evidence keeps its trust chips, drawn from the class the server derived', () => {
    const html = detailOfFull();
    const chips = [...html.matchAll(/<span class="trust-flag ([\w-]+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(chips, ['trust-reported', 'trust-observed', 'trust-ai']);
  });

  it('every secondary section is a <details> with no `open`, and each carries its own name', () => {
    const html = detailOfFull();
    const folds = [...html.matchAll(/<details class="([^"]*)">\s*<summary class="item-section-title">([^<]+)<\/summary>/g)];
    assert.deepStrictEqual(
      folds.map((m) => m[2]),
      ['Evidence', 'Provenance / trust', 'Source', 'Technical details', 'Raw payload'],
      'the collapsed sections are not the ones D.9 collapses, or they are not in its order'
    );
    // `open` on any of them would mean it is not collapsed by default. The
    // opening tags above are matched without it, so this is the check that a
    // second attribute did not creep in beside the class.
    assert.ok(!/<details[^>]+open/.test(html), 'a secondary section is drawn open');
    assert.strictEqual((html.match(/<details/g) || []).length, 5, 'a disclosure was added or lost');
  });

  it('the raw payload is still the payload as it was stored, collapsed and last', () => {
    const html = detailOfFull();
    assert.match(html, /<details class="attention-fold attention-raw">/);
    assert.ok(html.indexOf('attention-raw') > html.indexOf('Uncertainty'), 'the raw payload comes before what a person came to read');
    assert.match(html, /occupied_at/, 'the stored payload is not actually in the raw block');
    // Every envelope key too: the raw block is the whole payload, which is what
    // the subtraction above may not touch.
    for (const key of ['kind', 'source_label', 'category', 'why', 'what_changed', 'recommendation', 'confidence']) {
      // esc() has already turned the JSON's quotes into entities by here.
      assert.ok(html.includes(`&quot;${key}&quot;`), `the raw payload lost \`${key}\``);
    }
  });

  it("the producer's declared responses are drawn as information, under the technical details", () => {
    const html = detailOfFull();
    const technical = html.slice(html.indexOf('>Technical details<'));
    assert.match(technical, /Responses this producer says it can act on: approve, reject, note/);
  });

  it('the head names the group and the two hidden populations, and no longer leads with the identifiers', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
    const head = html.slice(html.indexOf('<div class="head">'), html.indexOf('</div>', html.indexOf('<div class="head">')));
    assert.match(head, /attention-group-chip/, 'the detail no longer says which group this item is in');
    assert.ok(!head.includes(item.producer), 'the raw producer string still leads the detail');
    assert.ok(!head.includes(item.item_id), 'the raw item id still leads the detail');
    // Moved, not deleted (D.6): both are in the section D.9 names for them.
    const technical = html.slice(html.indexOf('>Technical details<'));
    assert.ok(technical.includes(item.producer) && technical.includes(item.item_id));
  });
});

// ---------------------------------------------------------------------------
// 5b. the envelope is drawn ONCE (T-0518, defect 6)
// ---------------------------------------------------------------------------

describe('the attention envelope reaches the page exactly once (T-0518)', () => {
  // The raw payload is the whole payload by design and is the one place a key
  // is allowed to appear again — so it is taken out before anything is counted.
  // What is left is what a person reads, with the tags removed so that a
  // control named after a decision type is not mistaken for a producer's value.
  function readableTextOf(html) {
    const withoutRaw = html.replace(/<details class="attention-fold attention-raw">[\s\S]*?<\/details>/, '');
    assert.ok(withoutRaw.length < html.length, 'the raw block was not found where it was removed');
    return withoutRaw.replace(/<[^>]*>/g, '\n');
  }

  function occurrences(haystack, needle) {
    return haystack.split(needle).length - 1;
  }

  // Every value the market-like fixture puts in the envelope, flattened to the
  // strings a reader would see. Taken from the fixture itself rather than
  // retyped, so a fixture that grows a key is covered without an edit here.
  function envelopeValues() {
    const context = buildFullEnvelopeItem().context;
    const out = [];
    for (const [key, value] of Object.entries(context)) {
      if (typeof value === 'string') out.push([key, value]);
      else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
        value.forEach((entry, i) => out.push([`${key}[${i}]`, entry]));
      }
    }
    return out;
  }

  it('no envelope value is rendered in two places, asserted per key', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const text = readableTextOf(run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result);
    const values = envelopeValues();
    assert.ok(values.length >= 10, 'the fixture stopped populating the envelope this asserts about');
    for (const [key, value] of values) {
      assert.ok(
        occurrences(text, value) <= 1,
        `\`${key}\` is rendered ${occurrences(text, value)} times: "${value}"`
      );
    }
  });

  it('and the once is not zero: every envelope key with a reading position is still drawn', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const text = readableTextOf(run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result);
    const context = buildFullEnvelopeItem().context;
    const drawn = [
      context.source_label,
      context.why,
      context.what_changed,
      context.recommendation,
      context.confidence,
      ...context.uncertainty,
      ...context.limitations,
      ...context.responses,
    ];
    for (const value of drawn) {
      assert.strictEqual(occurrences(text, value), 1, `"${value}" was removed rather than drawn once`);
    }
  });

  it('the context block draws the residual keys the SERVER named, and nothing the reading consumed', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
    const technical = html.slice(html.indexOf('>Technical details<'));
    assert.deepStrictEqual(
      [...technical.matchAll(/<dt>([^<]+)<\/dt>/g)].map((m) => m[1]).filter((k) => item.context_residual.includes(k)),
      item.context_residual,
      'the drawn context keys are not the residual the read path named'
    );
    for (const key of ['kind', 'source_label', 'category', 'why', 'what_changed', 'recommendation', 'confidence', 'uncertainty', 'limitations', 'responses']) {
      assert.ok(!html.includes(`<dt>${key}</dt>`), `\`${key}\` is drawn a second time as a context row`);
    }
    // The producer's own vocabulary is untouched, values and all.
    assert.ok(item.context_residual.length >= 3, 'the fixture no longer carries domain keys to check');
    assert.match(technical, /<dt>tolerance_mm<\/dt>/);
    assert.match(technical, /NW-4/, "a producer's own nested block stopped being drawn");
  });

  it('the client holds no copy of the envelope key list — the subtraction is the read path\'s', () => {
    const stripped = stripProse(attentionSectionSource());
    assert.ok(!stripped.includes('ATTENTION_CONTEXT_KEYS'), 'the client names the server\'s key list');
    for (const key of ATTENTION_CONTEXT_KEYS) {
      assert.ok(
        !stripped.includes(`'${key}'`) && !stripped.includes(`"${key}"`),
        `the envelope key "${key}" appears as a string literal in the client — a second copy of the list that will go stale`
      );
    }
    // What it does hold is the field the server derived, read by name.
    assert.ok(stripped.includes('context_residual'), 'the client no longer reads the residual the server named');
  });

  it('an item that declared no envelope has its context drawn whole', () => {
    // Its `category` and `why` are the producer's OWN fields, which briefboard
    // never read out of it: subtracting the convention's names here would hide
    // a producer's vocabulary behind a reading that never happened.
    const item = wireItems([
      { schema_version: SCHEMA_VERSION, producer: 'a-producer', item_id: 'undeclared', statement: 'it happened',
        context: { category: 'a producer word', why: 'its own reason', berth: 'north' } },
    ])[0];
    assert.strictEqual(item.attention.declared, false);
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
    for (const key of ['category', 'why', 'berth']) {
      assert.ok(html.includes(`<dt>${key}</dt>`), `\`${key}\` disappeared from an undeclared context`);
    }
    assert.match(html, /a producer word/);
    assert.match(html, /its own reason/);
  });
});

// ---------------------------------------------------------------------------
// 5c. where the class labels come from (T-0519, D.9)
// ---------------------------------------------------------------------------

describe('Provenance / trust says where the labels come from, and is not the evidence list again (T-0519)', () => {
  function detailOf(item) {
    return run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
  }

  /** The section's own markup, heading to closing tag. */
  function provenanceOf(html) {
    const at = html.indexOf('>Provenance / trust<');
    if (at === -1) return '';
    return html.slice(at, html.indexOf('</details>', at));
  }

  it('the section has a real body, not a heading over nothing', () => {
    const section = provenanceOf(detailOf(wireItems([buildFullEnvelopeItem()])[0]));
    assert.ok(section, 'the section is not drawn for an item that carries evidence');
    const text = section.replace(/<[^>]*>/g, ' ').replace('Provenance / trust', '').replace(/\s+/g, ' ').trim();
    assert.ok(text.length > 120, `the section body is ${text.length} characters — a heading over nothing`);
    assert.strictEqual((section.match(/<li>/g) || []).length, 3, 'the three guarantees are not three list items');
  });

  it('it says the same thing for a three-entry item and a five-entry one, so it is not the list again', () => {
    // The sharpest form of "no heading over a restatement of the evidence
    // list": a body that varied with the list could not be identical across two
    // items whose lists differ in length, in type and in class. This is what
    // goes red if the section is ever refilled with the composition of the
    // evidence — which is the defect T-0518 removed one section higher.
    const market = wireItems([buildFullEnvelopeItem()])[0];
    const project = wireItems([buildSparseEnvelopeItem()])[0];
    assert.notDeepStrictEqual(market.evidence.map((e) => e.class), project.evidence.map((e) => e.class));
    assert.strictEqual(provenanceOf(detailOf(market)), provenanceOf(detailOf(project)));
  });

  it('no entry of the evidence list is restated inside it', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const section = provenanceOf(detailOf(item));
    for (const e of item.evidence) {
      assert.ok(!section.includes(e.ref), `the evidence ref "${e.ref}" was restated under a second heading`);
    }
    assert.ok(!section.includes('trust-flag'), 'the per-entry class chips were drawn a second time');
    assert.ok(!section.includes('attention-trust-chip'), "the card's class chips were drawn here as well");
    assert.ok(!/>\s*\d+\s*</.test(section), 'a count of the evidence was drawn under a second heading');
  });

  it('an item with no evidence draws no such section — a section with no body is not drawn', () => {
    const bare = wireItems([envelopeItem({ item_id: 'bare', evidence: [] }, { category: 'informational' })])[0];
    assert.strictEqual(bare.evidence.length, 0);
    assert.ok(!detailOf(bare).includes('Provenance / trust'), 'a section explaining class labels was drawn where none appear');
    // Not vacuous.
    assert.ok(detailOf(wireItems([buildFullEnvelopeItem()])[0]).includes('Provenance / trust'));
  });

  it('every string it adds is in all three dictionaries, and no dictionary draws a key name', () => {
    const keys = [
      'attention_sec_provenance',
      'attention_trust_derived',
      'attention_trust_rule_ai',
      'attention_trust_rule_reported',
      'attention_trust_rule_confidence',
    ];
    const dicts = dictionaries();
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const sparse = wireItems([buildSparseEnvelopeItem()])[0];
    for (const lang of ['en', 'ru', 'ja']) {
      const html = run(
        `(function () { setLang(${JSON.stringify(lang)}); return attentionDetailHtml(${JSON.stringify(item)}, []); })()`
      ).result;
      for (const key of keys) {
        const text = dicts[lang][key];
        assert.ok(text, `${lang} has no ${key}`);
        assert.ok(html.includes(text), `${lang} did not draw ${key}`);
        assert.ok(!html.includes(key), `${lang} drew the key name ${key} instead of a translation`);
      }
      // The card's own class words are translated too, and are still distinct
      // words in every language: a language in which two classes read the same
      // has lost D.13's word half wherever it is spoken.
      const card = run(
        `(function () { setLang(${JSON.stringify(lang)}); return attentionCardHtml(${JSON.stringify(sparse)}, 0, []); })()`
      ).result;
      const words = chipsOf(card).map((c) => c[1]);
      assert.strictEqual(words.length, 3, `${lang} drew ${words.length} chips`);
      assert.strictEqual(new Set(words).size, 3, `${lang} draws two classes with the same word`);
      for (const w of words) assert.ok(!/^trust_/.test(w), `${lang} drew a key name on a chip: ${w}`);
    }
    for (const lang of ['ru', 'ja']) {
      assert.notStrictEqual(dicts[lang].attention_trust_derived, dicts.en.attention_trust_derived, `${lang} was never translated`);
      assert.notStrictEqual(dicts[lang].trust_observed, dicts.en.trust_observed, `${lang}'s class words were never translated`);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. the decision controls
// ---------------------------------------------------------------------------

describe('every item offers approve, reject and note, whatever it declares (T-0510)', () => {
  function controlsOf(item) {
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
    return [...html.matchAll(/data-attention-submit="(\w+)"/g)].map((m) => m[1]);
  }

  it('an item declaring all three, one, or none draws the same three controls', () => {
    const all = wireItems([envelopeItem({ item_id: 'a' }, { category: 'informational', responses: ['approve', 'reject', 'note'] })])[0];
    const one = wireItems([envelopeItem({ item_id: 'b' }, { category: 'informational', responses: ['approve'] })])[0];
    const none = wireItems([envelopeItem({ item_id: 'c' }, { category: 'informational' })])[0];
    for (const item of [all, one, none]) {
      assert.deepStrictEqual(controlsOf(item), ['approve', 'reject', 'note'], 'a declaration changed the control set');
    }
    // ... and the declaration is still drawn, as information.
    assert.match(run(`attentionDetailHtml(${JSON.stringify(one)}, [])`).result, /Responses this producer says it can act on: approve/);
    assert.ok(!run(`attentionDetailHtml(${JSON.stringify(none)}, [])`).result.includes('Responses this producer'));
  });
});

describe('recording a decision (T-0510)', () => {
  const ITEM = () => wireItems([envelopeItem({ item_id: 'an-item' }, { category: 'informational' })]);

  const OPEN_AND_TYPE = `
    var overlay = openAttentionDetail(0);
    var panel = overlay.querySelector('.panel');
    panel.querySelector('[data-attention-actor]').value = 'Dana';
    panel.querySelector('[data-attention-reason]').value = 'checked the numbers myself';
  `;

  it('approve sends one POST carrying the typed actor and the server\'s own subject id', async () => {
    const { state } = await runAsync(
      inView(`
        ${OPEN_AND_TYPE}
        await submitDecision(overlay, 'approve');
        return 'done';
      `),
      { items: ITEM() }
    );
    assert.strictEqual(state.posts.length, 1);
    assert.deepStrictEqual(state.posts[0], {
      actor: 'Dana',
      subject: { kind: 'item', id: 'an-item' },
      type: 'approve',
      reason: 'checked the numbers myself',
    });
    const posted = state.calls.filter((c) => c.url === '/api/decision' && c.opts && c.opts.method === 'POST');
    assert.strictEqual(posted[0].opts.headers['Content-Type'], 'application/json');
  });

  for (const type of ['reject', 'note']) {
    it(`${type} sends the same thing with its own type`, async () => {
      const { state } = await runAsync(
        inView(`
          ${OPEN_AND_TYPE}
          await submitDecision(overlay, '${type}');
          return 'done';
        `),
        { items: ITEM() }
      );
      assert.strictEqual(state.posts.length, 1);
      assert.strictEqual(state.posts[0].type, type);
      assert.strictEqual(state.posts[0].subject.id, 'an-item');
    });
  }

  it('a note with no text is refused in the client and sends nothing', async () => {
    const { result, state } = await runAsync(
      inView(`
        var overlay = openAttentionDetail(0);
        var panel = overlay.querySelector('.panel');
        panel.querySelector('[data-attention-actor]').value = 'Dana';
        panel.querySelector('[data-attention-reason]').value = '   ';
        await submitDecision(overlay, 'note');
        return panel.querySelector('[data-attention-error]').textContent;
      `),
      { items: ITEM() }
    );
    assert.strictEqual(state.posts.length, 0, 'an empty note reached the wire');
    assert.strictEqual(result, 'A note needs text.');
  });

  it('approve and reject do not require the text', async () => {
    const { state } = await runAsync(
      inView(`
        var overlay = openAttentionDetail(0);
        overlay.querySelector('.panel').querySelector('[data-attention-actor]').value = 'Dana';
        await submitDecision(overlay, 'approve');
        return 'done';
      `),
      { items: ITEM() }
    );
    assert.strictEqual(state.posts.length, 1);
    assert.strictEqual(state.posts[0].reason, '');
  });

  it('an empty or whitespace-only actor is refused before any request is made, and says why', async () => {
    for (const typed of ['', '   ']) {
      const { result, state } = await runAsync(
        inView(`
          var overlay = openAttentionDetail(0);
          var panel = overlay.querySelector('.panel');
          panel.querySelector('[data-attention-actor]').value = ${JSON.stringify(typed)};
          panel.querySelector('[data-attention-reason]').value = 'anything';
          await submitDecision(overlay, 'approve');
          return JSON.stringify({
            error: panel.querySelector('[data-attention-error]').textContent,
            marked: panel.querySelector('[data-attention-actor]').classList.contains('invalid'),
            focused: panel.querySelector('[data-attention-actor]').focused
          });
        `),
        { items: ITEM() }
      );
      assert.strictEqual(state.posts.length, 0, `an actor of ${JSON.stringify(typed)} reached the wire`);
      const out = JSON.parse(result);
      assert.strictEqual(out.error, 'Type who is deciding before recording anything.');
      assert.ok(out.marked && out.focused, 'the refusal did not point at the field it is about');
    }
  });

  it('the actor field is seeded from localStorage and from nothing else', async () => {
    const { sandbox } = await runAsync(
      inView(`
        ${OPEN_AND_TYPE}
        await submitDecision(overlay, 'approve');
        return 'done';
      `),
      { items: ITEM() }
    );
    assert.strictEqual(sandbox.localStorage.getItem('decision-actor'), 'Dana');
    // And the seeding really is that value, drawn into the field.
    const seeded = run(`attentionFormHtml()`, {}).result;
    assert.match(seeded, /value=""/, 'an empty store seeded something other than nothing');
    const withStore = runInSandbox(UI_SRC, createSandbox({ storage: { 'decision-actor': 'Ines' } }), `attentionFormHtml()`);
    assert.match(withStore, /value="Ines"/);
  });

  it('two clicks in a row produce exactly one POST', async () => {
    const { state } = await runAsync(
      inView(`
        ${OPEN_AND_TYPE}
        var first = submitDecision(overlay, 'approve');
        var second = submitDecision(overlay, 'approve');
        await first;
        await second;
        return 'done';
      `),
      { items: ITEM() }
    );
    assert.strictEqual(state.posts.length, 1, 'the second click while the first was in flight recorded a second decision');
  });

  it('the controls are disabled while the request is in flight, and enabled again afterwards', async () => {
    // The DOM half of the same guard: the flag stops a second call, and this is
    // what a person sees while it is stopped.
    const { result } = await runAsync(
      inView(`
        ${OPEN_AND_TYPE}
        var seen = [];
        var buttons = [];
        overlay.querySelector('.panel').querySelectorAll = function () { return buttons; };
        for (var i = 0; i < 3; i++) buttons.push(document.createElement('button'));
        var p = submitDecision(overlay, 'approve');
        seen.push(buttons.map(function (b) { return b.disabled === true; }));
        seen.push(decisionInFlight);
        await p;
        seen.push(buttons.map(function (b) { return b.disabled === true; }));
        seen.push(decisionInFlight);
        return JSON.stringify(seen);
      `),
      { items: ITEM() }
    );
    const [duringDisabled, duringFlag, afterDisabled, afterFlag] = JSON.parse(result);
    assert.deepStrictEqual(duringDisabled, [true, true, true], 'the controls stayed live while the request was out');
    assert.strictEqual(duringFlag, true);
    assert.deepStrictEqual(afterDisabled, [false, false, false], 'the controls were never re-enabled');
    assert.strictEqual(afterFlag, false);
  });

  it('a 400 shows the server\'s own words and leaves the typed text where it was', async () => {
    const { result, state } = await runAsync(
      inView(`
        ${OPEN_AND_TYPE}
        await submitDecision(overlay, 'approve');
        var panel = overlay.querySelector('.panel');
        return JSON.stringify({
          error: panel.querySelector('[data-attention-error]').textContent,
          actor: panel.querySelector('[data-attention-actor]').value,
          reason: panel.querySelector('[data-attention-reason]').value
        });
      `),
      { items: ITEM(), postStatus: 400, postError: '--type must be one of: approve, reject, note' }
    );
    const out = JSON.parse(result);
    assert.strictEqual(state.posts.length, 1);
    assert.strictEqual(out.error, '--type must be one of: approve, reject, note');
    assert.strictEqual(out.actor, 'Dana');
    assert.strictEqual(out.reason, 'checked the numbers myself', 'a failed request threw away what a person wrote');
  });

  it('a success reloads both stores and redraws the detail into the decided state, with a confirmation', async () => {
    const { result, state } = await runAsync(
      inView(`
        ${OPEN_AND_TYPE}
        await submitDecision(overlay, 'approve');
        var panel = overlay.querySelector('.panel');
        return JSON.stringify({
          confirm: panel.querySelector('[data-attention-confirm]').textContent,
          html: panel.innerHTML
        });
      `),
      { items: ITEM() }
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.confirm, 'Approve recorded as Dana');
    // D.11: a decision was recorded, and that is the whole claim. The board
    // never says an agent learned anything, never says a producer acted, and
    // never implies a consequence outside itself — in any of the three
    // languages, which is where such a sentence would be smuggled back in.
    for (const [lang, confirmation] of Object.entries(dictionaries())) {
      const text = confirmation.attention_decision_recorded;
      assert.ok(text.includes('{type}') && text.includes('{actor}'), `${lang}: the confirmation names neither the type nor the actor`);
      for (const claim of ['agent', 'learn', 'produc', 'sent', 'notif', 'apply', 'applied', 'агент', 'отправ', 'уведом', 'エージェント', '送信', '通知']) {
        assert.ok(!text.toLowerCase().includes(claim), `${lang}: the confirmation claims "${claim}" happened somewhere else`);
      }
    }
    assert.ok(!out.html.includes('data-attention-form'), 'the form was still open after the decision was recorded');
    assert.match(out.html, /Recorded decision/);
    assert.match(out.html, /Dana/);
    // Both stores were re-read after the write: no polling, one reload.
    // Entering the view is the first read, the write's reload is the second.
    assert.strictEqual(itemReads(state), 2, 'the view did not reload exactly once after the write');
  });
});

describe('an item that already carries a decision (T-0510)', () => {
  const ITEM = () => wireItems([envelopeItem({ item_id: 'an-item' }, { category: 'informational' })]);

  it('draws the decision and no open form, on first open and on reopen, and posts nothing', async () => {
    const { result, state } = await runAsync(
      inView(`
        var first = openAttentionDetail(0).querySelector('.panel');
        closeTop();
        var second = openAttentionDetail(0).querySelector('.panel');
        return JSON.stringify({
          firstHtml: attentionDetailHtml(externalItemsCache[0], decisionsCache),
          formInFirst: attentionDetailHtml(externalItemsCache[0], decisionsCache).indexOf('data-attention-form') !== -1
        });
      `),
      {
        items: ITEM(),
        decisions: [decisionRecord({ type: 'approve', actor: 'Ines', reason: 'agreed', recorded: '2026-09-05 09:00:00' })],
      }
    );
    const out = JSON.parse(result);
    assert.ok(!out.formInFirst, 'an item that already carries a decision drew an open form');
    assert.match(out.firstHtml, /Recorded decision/);
    assert.match(out.firstHtml, /Ines/);
    assert.match(out.firstHtml, /agreed/);
    assert.match(out.firstHtml, /Add another decision to the history/);
    assert.strictEqual(state.posts.length, 0, 'opening and reopening a decided item wrote something');
  });

  it('the recorded decision states all four facts — type, actor, timestamp, note — in one box (T-0518)', () => {
    const item = wireItems([envelopeItem({ item_id: 'an-item' }, { category: 'informational' })])[0];
    const decisions = [decisionRecord({ type: 'reject', actor: 'Ines', reason: 'the tolerance is unverified', recorded: '2026-09-05 09:00:00' })];
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, ${JSON.stringify(decisions)})`).result;
    const start = html.indexOf('<div class="attention-decision-current">');
    assert.ok(start !== -1, 'the current decision has no box of its own, so nothing says the item is decided');
    // Bounded by the control that follows the block, not by the history's
    // label: with one record there IS no history any more (T-0536), and a
    // boundary that is not in the string slices to the end of the document and
    // makes every assertion below about the whole detail instead of the box.
    const after = html.indexOf('<div class="form-actions"', start);
    assert.ok(after !== -1, 'nothing follows the recorded decision, so the box has no end to slice to');
    const box = html.slice(start, after);
    assert.match(box, /Recorded decision/);
    assert.match(box, /Reject/, 'the box does not say which decision was recorded');
    assert.match(box, /Ines/, 'the box does not say who recorded it');
    assert.match(box, /recorded 2026-09-05 09:00:00/, 'the box does not say when it was recorded');
    assert.match(box, /the tolerance is unverified/, 'the note went missing from the recorded decision');
    // D.13: the type is a WORD in the box, not a colour on it.
    assert.match(box, /<span class="attention-decision-type">Reject<\/span>/);
  });

  it('the history shows every record for the subject, oldest first, and hides none of them', () => {
    const item = wireItems([envelopeItem({ item_id: 'an-item' }, { category: 'informational' })])[0];
    const decisions = [
      decisionRecord({ type: 'note', actor: 'A', reason: 'first', recorded: '2026-09-01 09:00:00' }),
      decisionRecord({ type: 'reject', actor: 'B', reason: 'second', recorded: '2026-09-02 09:00:00' }),
      decisionRecord({ type: 'approve', actor: 'C', reason: 'third', recorded: '2026-09-03 09:00:00' }),
      // Another item's record: it belongs to no part of this drawing.
      decisionRecord({ subject: { kind: 'item', id: 'somebody-else' }, actor: 'D', reason: 'a record about a different subject' }),
    ];
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, ${JSON.stringify(decisions)})`).result;
    const history = html.slice(html.indexOf('Every record for this item'));
    assert.ok(history.indexOf('first') < history.indexOf('second'), 'the history is not in append order');
    assert.ok(history.indexOf('second') < history.indexOf('third'));
    assert.ok(!html.includes('a record about a different subject'), "another item's decision was drawn on this one");
    // The current one is the LAST in record order, not the newest stamp.
    const current = html.slice(html.indexOf('Recorded decision'), html.indexOf('Every record for this item'));
    assert.match(current, /third/);
  });

  it('the current decision is the last RECORD, not the newest stamp', () => {
    const item = wireItems([envelopeItem({ item_id: 'an-item' }, { category: 'informational' })])[0];
    // The later record carries an EARLIER stamp: a producer, a clock or a hand
    // edit can do that, and the board orders by what it observed.
    const decisions = [
      decisionRecord({ type: 'approve', actor: 'A', reason: 'earlier record, later stamp', recorded: '2026-09-09 09:00:00' }),
      decisionRecord({ type: 'reject', actor: 'B', reason: 'later record, earlier stamp', recorded: '2026-09-01 09:00:00' }),
    ];
    const card = run(`attentionCardHtml(${JSON.stringify(item)}, 0, ${JSON.stringify(decisions)})`).result;
    assert.match(card, /type-reject/, 'the badge followed the stamp rather than the record order');
  });

  it('a stored type outside the three is never the current decision, and says what it is', () => {
    const item = wireItems([envelopeItem({ item_id: 'an-item' }, { category: 'informational' })])[0];
    const decisions = [
      decisionRecord({ type: 'approve', actor: 'A', reason: 'a real one', recorded: '2026-09-01 09:00:00' }),
      // readDecision() nulls a type it does not know; this is that record.
      decisionRecord({ type: null, actor: 'B', reason: 'something else', recorded: '2026-09-02 09:00:00' }),
    ];
    const card = run(`attentionCardHtml(${JSON.stringify(item)}, 0, ${JSON.stringify(decisions)})`).result;
    assert.match(card, /type-approve/, 'a record that is not a decision was taken as the current one');
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, ${JSON.stringify(decisions)})`).result;
    assert.match(html, /not a decision type/);
  });

  it('a record with no actor is drawn as naming nobody, never as an anonymous approval', () => {
    const item = wireItems([envelopeItem({ item_id: 'an-item' }, { category: 'informational' })])[0];
    const html = run(
      `attentionDetailHtml(${JSON.stringify(item)}, ${JSON.stringify([decisionRecord({ actor: '' })])})`
    ).result;
    assert.match(html, /names nobody/);
  });

  it('"decide again" opens the form, and its label says it ADDS to the history', async () => {
    const { result } = await runAsync(
      inView(`
        var overlay = openAttentionDetail(0);
        var before = attentionDetailHtml(externalItemsCache[0], decisionsCache);
        attentionDecideAgain = true;
        var after = attentionDetailHtml(externalItemsCache[0], decisionsCache);
        return JSON.stringify({ before: before, after: after });
      `),
      { items: ITEM(), decisions: [decisionRecord({})] }
    );
    const out = JSON.parse(result);
    assert.ok(!out.before.includes('data-attention-form'));
    assert.ok(out.after.includes('data-attention-form'), 'the deliberate control did not reveal the form');
    assert.match(out.before, /Add another decision to the history/);
    assert.ok(!/replace|change the decision/i.test(out.before), 'the control claims a decision can be replaced');
  });
});

// ---------------------------------------------------------------------------
// a single record is drawn once, and every later one is still drawn (T-0536)
// ---------------------------------------------------------------------------

describe('the decision block never says the same record twice, and never drops one (T-0536)', () => {
  const ITEM = () => wireItems([envelopeItem({ item_id: 'an-item' }, { category: 'informational' })])[0];

  /** Every `.attention-decision-row` in the drawing, current box and history alike. */
  function rows(html) {
    return (html.match(/class="attention-decision-row"/g) || []).length;
  }

  // The pair is the whole test, and neither half means anything alone: one
  // record drawn once is also what a build that deleted the history draws, and
  // three rows for two records is also what today's duplication draws for one.
  it('one record is drawn once, and two are drawn in full with the current one named', () => {
    const item = ITEM();
    const one = [decisionRecord({ type: 'approve', actor: 'Ines', reason: 'the only record', recorded: '2026-09-05 09:00:00' })];
    const two = one.concat([
      decisionRecord({ type: 'note', actor: 'Rowan', reason: 'and then looked again', recorded: '2026-09-06 09:00:00' }),
    ]);

    const single = run(`attentionDetailHtml(${JSON.stringify(item)}, ${JSON.stringify(one)})`).result;
    assert.strictEqual(rows(single), 1, 'the one record on this item is drawn more than once');
    assert.match(single, /Recorded decision/, 'the record is drawn, but nothing says it is what is recorded now');
    assert.ok(!single.includes('Every record for this item'), 'the history repeats the box directly above it');
    // Drawn once means drawn: the record itself is still on the screen.
    assert.match(single, /Ines/);
    assert.match(single, /the only record/);

    const both = run(`attentionDetailHtml(${JSON.stringify(item)}, ${JSON.stringify(two)})`).result;
    assert.strictEqual(rows(both), 3, 'the current decision plus both records of the history is not what was drawn');
    assert.match(both, /Every record for this item/, 'the history disappeared instead of the duplication');
    assert.ok(both.includes('the only record') && both.includes('and then looked again'), 'the history lost a record');
    const current = both.slice(both.indexOf('Recorded decision'), both.indexOf('Every record for this item'));
    assert.match(current, /Rowan/, 'the box above the history does not name the current decision');
  });

  // The one case in which a single record is NOT the box above: a type this
  // build does not know is never the current decision, so the history is the
  // only place it can be drawn — and it is still drawn.
  it('a lone record of an unknown type is still drawn, because no box above it holds it', () => {
    const item = ITEM();
    const unknown = [unknownTypeRecord({ reason: 'sent it upstairs' })];
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, ${JSON.stringify(unknown)})`).result;
    assert.strictEqual(rows(html), 1, 'the unknown record is drawn a number of times other than once');
    assert.ok(!html.includes('Recorded decision'), 'a type this build does not know was drawn as the current decision');
    assert.match(html, /Every record for this item/, 'the record with no box above it lost its history too');
    assert.match(html, /sent it upstairs/, 'the record was dropped from the page altogether');
  });

  // What the label above the record no longer says, the control below it still
  // does — the store is append-only and the words on screen say so.
  it('the append-only rule is still in words on the control, in all three languages', () => {
    const item = ITEM();
    const one = JSON.stringify([decisionRecord({ type: 'approve', actor: 'Ines' })]);
    for (const [lang, said] of [
      ['en', 'Add another decision to the history'],
      ['ru', 'Добавить ещё одно решение в историю'],
      ['ja', '履歴にもう一つ判断を追加する'],
    ]) {
      const html = run(`(function () { setLang('${lang}'); return attentionDetailHtml(${JSON.stringify(item)}, ${one}); })()`).result;
      assert.ok(html.includes(said), `${lang} no longer says that a further decision is added to a history`);
    }
  });
});

describe('the ambiguous subject gets no controls (T-0510, T-0509 refinement 6)', () => {
  function ambiguousPair() {
    const items = wireItems([
      envelopeItem({ producer: 'one-producer', item_id: 'shared-id' }, { category: 'informational' }),
      envelopeItem({ producer: 'other-producer', item_id: 'shared-id' }, { category: 'informational' }),
    ]);
    assert.ok(items.every((i) => i.subject_ambiguous === true), 'the server no longer reports the ambiguity');
    return items;
  }

  it('draws the reason instead of the form, and still shows the records matching the id, marked', () => {
    const items = ambiguousPair();
    const decisions = [decisionRecord({ subject: { kind: 'item', id: 'shared-id' }, reason: 'recorded earlier' })];
    const html = run(`attentionDetailHtml(${JSON.stringify(items[0])}, ${JSON.stringify(decisions)})`).result;
    assert.ok(!html.includes('data-attention-form'), 'a form was drawn for an ambiguous subject');
    assert.ok(!html.includes('data-attention-submit'), 'a submit control was drawn for an ambiguous subject');
    assert.match(html, /No decision can be recorded here/);
    assert.match(html, /recorded earlier/);
    assert.match(html, /may belong to another item carrying this id/);
  });

  it('and submitting one anyway, by hand, still sends nothing', async () => {
    const { state } = await runAsync(
      inView(`
        var overlay = openAttentionDetail(0);
        await submitDecision(overlay, 'approve');
        return 'done';
      `),
      { items: ambiguousPair() }
    );
    assert.strictEqual(state.posts.length, 0, 'the withheld control was only withheld from the drawing');
  });
});

// ---------------------------------------------------------------------------
// 7. confidence, verbatim
// ---------------------------------------------------------------------------

describe('a producer\'s confidence is carried verbatim and never graded (T-0510)', () => {
  for (const [label, value] of [['a string', 'high'], ['a number', 0.82], ['a self-report of nothing', 'not-assessed']]) {
    it(`${label} renders as itself`, () => {
      const item = wireItems([envelopeItem({}, { category: 'informational', confidence: value })])[0];
      const html = run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
      assert.ok(html.includes('confidence: ' + value), `confidence was not drawn as "${value}"`);
      assert.ok(!/<meter|<progress|width:\s*\d/.test(html), 'a bar was drawn for a self-report');
      assert.ok(!html.includes('%'), 'a percentage was drawn for a self-report');
    });
  }

  it('nothing in the section compares, scales, buckets or orders it', () => {
    const section = stripProse(attentionSectionSource());
    for (const forbidden of ['parseFloat', 'Math.', 'toFixed', '.sort(']) {
      assert.ok(!section.includes(forbidden), `${forbidden} appears in the attention section`);
    }
    assert.ok(!/confidence\s*[<>]/.test(section), 'a confidence is compared');
    assert.ok(!/[<>]=?\s*[A-Za-z_$.]*confidence/.test(section), 'a confidence is compared');
    // The one function that reads it for display does nothing but escape it:
    // no branch on its value, no conversion, no second reader anywhere. (The
    // section does call Number() once — on the index of the card that was
    // clicked, which is not a confidence and is checked for right here.)
    const numbers = [...section.matchAll(/Number\(([^)]*)\)/g)].map((m) => m[1]);
    assert.deepStrictEqual(numbers, ['el.dataset.attentionIndex'], 'something else in the section is converted to a number');
    const body = functionSource('attentionConfidenceHtml').replace(/`[^`]*`/g, "''");
    for (const forbidden of ['Math', 'Number', '>', '<', '*', '/', '%']) {
      assert.ok(!body.includes(forbidden), `attentionConfidenceHtml grades its input: ${forbidden}`);
    }
    // ... and it does read the value, or the check above would be vacuous.
    assert.match(functionSource('attentionConfidenceHtml'), /a\.confidence/);
  });
});

// ---------------------------------------------------------------------------
// 7b. absence stays absent: a heading nobody asked for, and a bullet nobody sent
// ---------------------------------------------------------------------------

describe('a confidence alone does not open a Recommendation section (T-0551, D.10)', () => {
  const detailOf = (envelope) => {
    const item = wireItems([envelopeItem({}, { category: 'needs-decision', ...envelope })])[0];
    return run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
  };

  it('the producer that recommended nothing gets no heading saying it did', () => {
    const html = detailOf({ confidence: 'certain' });
    assert.ok(
      !html.includes('>Recommendation<'),
      'a heading says the producer recommended something it never sent'
    );
    // ... and the self-report is not lost to fix it (D.12): it is still there,
    // verbatim, in the place the card already puts it — a line of its own with
    // no heading, because the label `confidence:` is the producer's own key and
    // a heading is text the board would have to invent.
    assert.match(html, /<p class="attention-text attention-loose-confidence"><span class="attention-confidence">confidence: certain<\/span><\/p>/);
  });

  it('and the whole detail is free of a paragraph that opens on an empty string', () => {
    const html = detailOf({ confidence: 'certain' });
    assert.ok(
      !/<p class="attention-text">\s/.test(html),
      'a paragraph begins with the empty string a missing field left behind'
    );
  });

  it('both together are unchanged: the section, the recommendation first, the confidence beside it', () => {
    const html = detailOf({ recommendation: 'hold the second batch', confidence: 'certain' });
    assert.match(
      html,
      /<div class="item-section-title">Recommendation<\/div><p class="attention-text">hold the second batch <span class="attention-confidence">confidence: certain<\/span><\/p>/
    );
    // One place, not two: the loose line is drawn only when there is nothing to
    // sit beside, so the confidence is never said twice.
    assert.strictEqual((html.match(/attention-confidence/g) || []).length, 1);
  });

  it('a recommendation with no confidence is unchanged too', () => {
    const html = detailOf({ recommendation: 'hold the second batch' });
    assert.match(
      html,
      /<div class="item-section-title">Recommendation<\/div><p class="attention-text">hold the second batch <\/p>/
    );
    assert.ok(!html.includes('attention-confidence'), 'a confidence was drawn for a producer that sent none');
  });

  it('a producer that sent neither draws neither, as the sparse fixture already proves', () => {
    const item = wireItems([buildSparseEnvelopeItem()])[0];
    assert.deepStrictEqual(
      [item.attention.recommendation, item.attention.confidence],
      ['', ''],
      'the sparse fixture started sending one of the two'
    );
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
    assert.ok(!html.includes('>Recommendation<'), 'an absent recommendation drew its heading');
    assert.ok(!html.includes('attention-confidence'), 'an absent confidence drew a line');
  });

  it('the confidence sits where the recommendation would have been, above the decision', () => {
    const html = detailOf({ why: 'two of four handovers are unsigned', confidence: 'certain' });
    const at = (needle) => {
      const i = html.indexOf(needle);
      assert.ok(i !== -1, `${needle} is not in the detail`);
      return i;
    };
    assert.ok(at('Why this needs your attention') < at('attention-confidence'));
    assert.ok(at('attention-confidence') < at('attention-decision-block'));
  });
});

describe('an empty entry is not an entry, on either surface (T-0551, T-0549)', () => {
  // Through the REAL store and the REAL reader, so what is asserted is what a
  // producer's payload actually becomes — not what a hand-written shape says.
  const itemWith = (envelope) => wireItems([envelopeItem({}, { category: 'needs-decision', ...envelope })])[0];
  const detailOf = (item) => run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;

  // One `it` per list. They share a reader, and a single case over all three
  // would go green on a fix that reached only the one that was reported.
  for (const list of ['uncertainty', 'limitations']) {
    it(`an empty string in \`${list}\` draws no bullet`, () => {
      const html = detailOf(itemWith({ [list]: ['a real one', '', 'another real one'] }));
      const items = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
      assert.deepStrictEqual(items, ['a real one', 'another real one']);
    });

    it(`a \`${list}\` of nothing but empty strings draws no list and no heading`, () => {
      const item = itemWith({ [list]: ['', '   '] });
      const html = detailOf(item);
      assert.ok(!html.includes('<li>'), 'a bullet was drawn for something nobody sent');
      assert.ok(!html.includes('attention-list-label'), 'a list label was drawn over nothing');
      assert.ok(
        !html.includes('Uncertainty and limitations'),
        'the section heading was drawn over a list with no entries'
      );
      // And the card says nothing either: the count reads the same list, which
      // is why the emptiness is decided in the reading and not in the drawing.
      assert.ok(!cardOf(item).includes('attention-qualifier'), `the card counted an empty ${list}`);
    });
  }

  it('an empty string in `responses` draws no response, and a list of them draws no line', () => {
    // The third list through the same reader, drawn by a third code path — the
    // one the finding did not name, and the reason it was checked.
    const some = detailOf(itemWith({ responses: ['approve', '', 'note'] }));
    assert.match(some, /Responses this producer says it can act on: approve, note/);
    const none = detailOf(itemWith({ responses: ['', '  '] }));
    assert.ok(!none.includes('Responses this producer'), 'a line was drawn for responses nobody declared');
  });

  it('an entry that only LOOKS empty is drawn verbatim, spaces and all', () => {
    // The over-fix this guards against: trimming the entry that is kept would
    // edit a producer's own words on the way to the screen.
    const html = detailOf(itemWith({ uncertainty: ['  padded  '] }));
    assert.ok(html.includes('<li>  padded  </li>'), 'the entry was trimmed on its way to the bullet');
  });
});

// ---------------------------------------------------------------------------
// 8. a producer's own large block
// ---------------------------------------------------------------------------

describe('a deeply nested producer block is reachable and does not dominate (T-0510, T-0511)', () => {
  function deepContext() {
    // ~250 rendered lines of nested JSON under one key, which is what a live
    // producer really sends beside its envelope.
    const rows = [];
    for (let i = 0; i < 40; i++) {
      rows.push({ id: i, nested: { a: i * 2, b: [i, i + 1, i + 2], c: { deep: 'value ' + i } } });
    }
    return { kind: 'attention-item', category: 'informational', producer_block: { rows, summary: { total: rows.length } } };
  }

  it('every key of it is drawn — the size is answered by the CSS, never by hiding a key', () => {
    const item = wireItems([envelopeItem({}, deepContext())])[0];
    const html = run(`attentionDetailHtml(${JSON.stringify(item)}, [])`).result;
    // Every key the envelope reading did not consume. The two it did — `kind`
    // and `category` — are drawn by the sections above instead of a second time
    // here (T-0518); nothing else about this block changed.
    assert.deepStrictEqual(item.context_residual, ['producer_block']);
    for (const key of item.context_residual) {
      assert.ok(html.includes('<dt>' + key + '</dt>'), `the context key "${key}" was hidden`);
    }
    assert.match(html, /value 39/, 'the deepest value of the block never reached the page');
    assert.match(html, /<pre class="item-json">/);
  });

  it('the block is height-bounded and scrolls', () => {
    const rule = UI_HTML.slice(UI_HTML.indexOf('.item-json {'), UI_HTML.indexOf('.item-section-title {'));
    assert.match(rule, /max-height:\s*\d+px/, '.item-json has no height bound');
    assert.match(rule, /overflow:\s*auto/, '.item-json does not scroll');
  });
});

// ---------------------------------------------------------------------------
// 9. loading, refreshing, and failing out loud
// ---------------------------------------------------------------------------

describe('the view loads both stores, refreshes on the frame it already gets, and never fails silently (T-0510)', () => {
  it('entering the view reads /api/item and /api/decision, in one pass each', async () => {
    const { state } = await runAsync(inView(`return 'done';`), {
      items: wireItems([envelopeItem({}, { category: 'informational' })]),
    });
    assert.strictEqual(itemReads(state), 1);
    assert.strictEqual(decisionReads(state), 1);
  });

  it('the load reads each store exactly once for the nav count, and draws no inbox (T-0514, D.15)', async () => {
    // The other counts in this file subtract these two reads by name; this is
    // where those numbers come from. WHAT CHANGED WITH D.15: the decision store
    // used to say nothing about how many items need a decision, so the counting
    // surface did not ask for it. It says it now — an item in the group that
    // carries a decision no longer needs one — so the TASKS path reads both,
    // once each, and still draws nothing into the hidden region.
    const { state, result } = await runAsync(
      `(async function () {
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        return JSON.stringify({ view: currentView, drew: document.getElementById('attention').innerHTML });
      })()`,
      { items: wireItems([envelopeItem({}, { category: 'needs-decision' })]) }
    );
    assert.strictEqual(state.calls.filter((c) => c.url === '/api/item').length, STARTUP_ITEM_READS);
    assert.strictEqual(
      state.calls.filter((c) => c.url === '/api/decision' && !(c.opts && c.opts.method)).length,
      STARTUP_DECISION_READS,
      'the task surface read the decision store more than once for one count'
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.view, 'board');
    assert.strictEqual(out.drew, '', 'the counting path drew the inbox into a hidden region');
  });

  it('says it is loading before the first answer, so an empty inbox and an unloaded one differ', () => {
    // Synchronous on purpose: this is the state between the switch and the
    // answer, which is exactly the one an await would step over.
    const { result } = run(`(function () {
      showView('attention');
      return document.getElementById('attention').innerHTML;
    })()`);
    assert.match(result, /Loading…/);
    assert.ok(!result.includes('No external items have been accepted yet'), 'an unloaded inbox read as an empty one');
  });

  it('the SSE frame refreshes the view while it is visible, and reads each store once and draws nothing while it is not', async () => {
    // What changed with T-0514: the frame reaches the task surface too, because
    // the nav's count has to stop being right the moment the stores do. What it
    // costs there is bounded and measured here — one read of each store (both,
    // since D.15 made the count a fact about both) and no drawing into a region
    // that is hidden.
    const onBoard = await runAsync(
      `(async function () {
        await new Promise(function (r) { setTimeout(r, 0); });
        var drewBefore = document.getElementById('attention').innerHTML;
        onBoardEvent('changed');
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        return JSON.stringify({ view: currentView, drew: document.getElementById('attention').innerHTML !== drewBefore });
      })()`,
      { items: [] }
    );
    const board = JSON.parse(onBoard.result);
    assert.strictEqual(board.view, 'board');
    assert.strictEqual(itemReads(onBoard.state), 1, 'the frame did not refresh the count on the task surface');
    assert.strictEqual(
      decisionReads(onBoard.state),
      1,
      'the frame did not refresh the decision store, so a decision recorded elsewhere would not lower the count'
    );
    assert.strictEqual(board.drew, false, 'the task surface drew the inbox into a hidden region');

    const onAttention = await runAsync(
      inView(`
        onBoardEvent('changed');
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        return 'done';
      `),
      { items: [] }
    );
    assert.strictEqual(itemReads(onAttention.state), 2, 'the frame did not refresh the view');
    assert.strictEqual(decisionReads(onAttention.state), 2, 'the visible view did not reload both stores');
  });

  it('there is no polling and no second stream', () => {
    const section = attentionSectionSource();
    assert.ok(!/setInterval/.test(section), 'the view polls');
    assert.ok(!/new EventSource/.test(section), 'the view opens a stream of its own');
  });

  it('a refused read draws the stated error, never an empty inbox', async () => {
    const { result } = await runAsync(
      inView(`return document.getElementById('attention').innerHTML;`),
      { items: [], itemStatus: 403 }
    );
    assert.match(result, /attention-error/);
    assert.match(result, /items are only served to a loopback address/);
    assert.ok(!result.includes('No external items have been accepted yet'), 'a failed load read as an empty inbox');
    assert.ok(!result.includes('attention-group'), 'a failed load drew groups as though it had loaded');
  });

  it('a dead server draws the stated unavailability', async () => {
    const { result } = await runAsync(inView(`return document.getElementById('attention').innerHTML;`), {
      items: [],
      throwOn: '/api/item',
    });
    assert.match(result, /The attention inbox is unavailable/);
  });

  it('an unreadable stored record is counted out loud', async () => {
    const { result } = await runAsync(inView(`return document.getElementById('attention').innerHTML;`), {
      items: [],
      itemsUnreadable: 2,
      decisionsUnreadable: 1,
    });
    assert.match(result, /3 stored record\(s\) could not be read/);
  });
});

// ---------------------------------------------------------------------------
// 9b. the dictionaries
// ---------------------------------------------------------------------------

// The two sources a dictionary key appears in are not the same source, and the
// guard below is about the difference (T-0527). A key is DEFINED in the three
// dictionaries and READ by the code around them. The guard used to ask "does
// anything read this?" of the whole page, dictionaries included, with an
// allow-set built by a regex over that same text — so every attention_group_*
// and attention_type_* key answered yes by being defined. Measured before the
// repair: `attention_group_zzz_dead` planted in all three dictionaries and read
// by nothing left this file at 136 tests, 136 pass; the same key written
// without the infix that put it in the allow-set gave 135 pass, 1 fail.
//
// So the two sources are separated here. What DEFINES a key is cut away, and
// what remains is what READS one.

const I18N_HEAD = '\nconst I18N = {';
const TOP_LEVEL_CLOSE = '\n};';

/** Where the three dictionaries start and end in the page's source. */
function dictionaryRegion(src) {
  const start = src.indexOf(I18N_HEAD);
  assert.ok(start !== -1, 'the I18N declaration moved or was renamed');
  const close = src.indexOf(TOP_LEVEL_CLOSE, start);
  assert.ok(close !== -1, 'the I18N declaration has no closing brace at the top level');
  return { start, end: close + TOP_LEVEL_CLOSE.length };
}

/**
 * The page's CODE: the source with the three dictionaries cut out of it, and
 * then with its own prose removed — a key named in a comment is discussed, not
 * read, and a comment that kept a dead key alive would be the same defect one
 * layer down.
 */
function readingSource(src) {
  const { start, end } = dictionaryRegion(src);
  return stripProse(src.slice(0, start) + src.slice(end));
}

/**
 * The keys read INDIRECTLY: the values of the two page-owned maps, each taken
 * from its own literal brace to brace. That boundary is why the allow-set
 * cannot drift back to sparing a key for being defined — a dictionary entry is
 * not inside either literal, and neither literal is inside the dictionaries.
 */
function indirectlyReadKeys(src) {
  const keys = new Set();
  for (const name of ['ATTENTION_GROUP_KEY', 'DECISION_TYPE_KEY']) {
    const head = src.indexOf(`const ${name} = {`);
    assert.ok(head !== -1, `${name} is not in the page`);
    const close = src.indexOf(TOP_LEVEL_CLOSE, head);
    assert.ok(close !== -1, `${name} has no closing brace at the top level`);
    const values = [...src.slice(head, close).matchAll(/:\s*'([^']+)'/g)].map((m) => m[1]);
    assert.ok(values.length > 0, `${name} maps nothing to a dictionary key`);
    for (const value of values) keys.add(value);
  }
  return keys;
}

/** Which of `keys` this view defines with nothing in `src` that reads them. */
function deadDictionaryKeys(src, keys) {
  const reading = readingSource(src);
  const indirect = indirectlyReadKeys(reading);
  return keys
    .filter((k) => /^(attention_|items?_)/.test(k))
    .filter((key) => !reading.includes(`'${key}'`) && !indirect.has(key));
}

/**
 * A COPY of the source with `key` defined in every language and read by none —
 * the experiment that showed the guard blind, run in memory so ui/index.html is
 * never touched.
 */
function plantDeadKey(src, key) {
  const { start, end } = dictionaryRegion(src);
  let region = src.slice(start, end);
  for (const lang of Object.keys(dictionaries())) {
    // `\r?` because ui/index.html is checked out with CRLF here and with LF
    // elsewhere, and an anchor that holds on only one of them is a guard that
    // passes on only one machine.
    const opener = region.match(new RegExp(`\\n  ${lang}: \\{\\r?\\n`));
    assert.ok(opener, `the ${lang} dictionary does not open where this plant expects it`);
    const head = opener.index + opener[0].length;
    region = `${region.slice(0, head)}    ${key}: 'planted',\n${region.slice(head)}`;
  }
  return src.slice(0, start) + region + src.slice(end);
}

describe('every string this view draws exists in all three languages, and no key outlived its reader (T-0510)', () => {
  it('every attention/item key is present and non-empty in en, ru and ja', () => {
    const dicts = dictionaries();
    const keys = Object.keys(dicts.en).filter((k) => /^(attention_|items?_)/.test(k));
    assert.ok(keys.length > 30, `expected the view's own vocabulary; saw ${keys.length} keys`);
    const missing = [];
    for (const lang of ['en', 'ru', 'ja']) {
      for (const key of keys) {
        if (typeof dicts[lang][key] !== 'string' || dicts[lang][key] === '') missing.push(`${lang}.${key}`);
      }
    }
    assert.deepStrictEqual(missing, []);
  });

  it('the three dictionaries hold exactly the same keys, so none was translated into only two', () => {
    const dicts = dictionaries();
    const en = Object.keys(dicts.en).sort();
    assert.deepStrictEqual(Object.keys(dicts.ru).sort(), en);
    assert.deepStrictEqual(Object.keys(dicts.ja).sort(), en);
  });

  it('no attention_/item_ key is left in the dictionaries with nothing that reads it', () => {
    // The ITEMS modal T-0510 replaced took its own strings with it. A key
    // nothing reads is the same dead weight as an unused constant, so this
    // checks the whole surviving vocabulary rather than the ones that changed.
    const dead = deadDictionaryKeys(UI_SRC, Object.keys(dictionaries().en));
    assert.deepStrictEqual(dead, [], 'dictionary keys nothing reads — delete them or draw them');
  });

  // The five cases below are that guard's own proof. Three plant a dead key and
  // watch it reported; one takes a live key's only reader away and watches THAT
  // reported; one holds the allow-set to the maps it is drawn from. The last two
  // are what tell a repaired guard from a deleted one — without an allow-set at
  // all, a key read only through a map would be reported dead.
  //
  // Each asks what the mutation ADDS to the report rather than what the report
  // holds, so a page that really does grow a dead key fails the case above and
  // not these four as well.
  function newlyReported(mutated, added = []) {
    const vocabulary = Object.keys(dictionaries().en);
    const before = deadDictionaryKeys(UI_SRC, vocabulary);
    return deadDictionaryKeys(mutated, vocabulary.concat(added)).filter((k) => !before.includes(k));
  }

  for (const key of ['attention_group_zzz_probe', 'attention_type_zzz_probe', 'attention_zzz_probe']) {
    it(`a key defined in all three dictionaries and read by nothing is reported: ${key}`, () => {
      // The planted key is named to the guard by hand because dictionaries()
      // reads the real page; in the source handed to it, the key IS defined.
      assert.deepStrictEqual(
        newlyReported(plantDeadKey(UI_SRC, key), [key]),
        [key],
        'a dictionary key nothing reads went unreported'
      );
    });
  }

  it('a key only NAMED in a comment is still reported, because a comment reads nothing', () => {
    const anchor = 'const ATTENTION_GROUP_KEY = {';
    const planted = plantDeadKey(UI_SRC, 'attention_group_zzz_probe').replace(
      anchor,
      `// once drawn as 'attention_group_zzz_probe'\n${anchor}`
    );
    assert.ok(planted.includes("'attention_group_zzz_probe'"), 'the mention was not planted');
    assert.deepStrictEqual(newlyReported(planted, ['attention_group_zzz_probe']), ['attention_group_zzz_probe']);
  });

  it('a key the two page-owned maps read is spared, and reported the moment the map stops reading it', () => {
    const member = /\n  NEEDS_DECISION: 'attention_group_needs_decision',\r?\n/;
    assert.match(UI_SRC, member, 'the ATTENTION_GROUP_KEY member this case removes moved or was renamed');
    assert.ok(indirectlyReadKeys(readingSource(UI_SRC)).has('attention_group_needs_decision'));
    // T-0517's attention_group_empty, replayed: the reader goes, the key stays.
    assert.deepStrictEqual(
      newlyReported(UI_SRC.replace(member, '\n')),
      ['attention_group_needs_decision'],
      'a key that lost its only reader went unreported'
    );
  });

  it('the allow-set is drawn from the two maps, so defining a key does not put it in the allow-set', () => {
    const planted = plantDeadKey(UI_SRC, 'attention_group_zzz_probe');
    assert.ok(planted.includes('attention_group_zzz_probe'), 'the plant did not take, so this case proves nothing');
    assert.ok(
      !readingSource(planted).includes('attention_group_zzz_probe'),
      'the source the guard reads still contains the dictionaries'
    );
    assert.ok(
      !indirectlyReadKeys(readingSource(planted)).has('attention_group_zzz_probe'),
      'a key joined the allow-set by being defined'
    );
    // And nothing else is in it: every member is a key one of the two maps names.
    assert.deepStrictEqual(
      [...indirectlyReadKeys(readingSource(UI_SRC))].sort(),
      [
        'attention_group_informational',
        'attention_group_needs_decision',
        'attention_group_suppressed',
        'attention_group_uncategorised',
        'attention_group_worth_reviewing',
        'attention_type_approve',
        'attention_type_note',
        'attention_type_reject',
      ],
      'the allow-set holds something neither map maps to'
    );
  });
});

// ---------------------------------------------------------------------------
// 10. what this surface may not do
// ---------------------------------------------------------------------------

describe('an attention item gets no lifecycle authority, and a decision changes no evidence (T-0510)', () => {
  it('the section names no status, calls no task route and writes no backlog', () => {
    // Code only: this section's own comments say what it does NOT reach for,
    // and a scan that read them would forbid writing the rule down.
    const section = stripProse(attentionSectionSource());
    for (const forbidden of ['/api/task', 'doc/backlog.md', "'in_progress'", "'ready'", "'done'", "'backlog'", 'statusLabel']) {
      assert.ok(!section.includes(forbidden), `the attention section reaches for "${forbidden}"`);
    }
    // The only route it writes to is the decision store.
    const writes = [...section.matchAll(/fetch\('([^']+)'/g)].map((m) => m[1]);
    assert.deepStrictEqual([...new Set(writes)].sort(), ['/api/decision', '/api/item']);
  });

  it('the same item renders the same evidence classes before and after a decision is recorded', async () => {
    const { result } = await runAsync(
      inView(`
        var before = attentionDetailHtml(externalItemsCache[0], decisionsCache);
        var overlay = openAttentionDetail(0);
        overlay.querySelector('.panel').querySelector('[data-attention-actor]').value = 'Dana';
        await submitDecision(overlay, 'approve');
        var after = attentionDetailHtml(externalItemsCache[0], decisionsCache);
        function chips(h) { return (h.match(/trust-flag ([\\w-]+)/g) || []).join(','); }
        return JSON.stringify({ before: chips(before), after: chips(after) });
      `),
      {
        items: wireItems([
          envelopeItem(
            {
              item_id: 'an-item',
              evidence: [
                { type: 'ai', ref: 'a model reading' },
                { type: 'session', ref: 'a run' },
              ],
            },
            { category: 'informational' }
          ),
        ]),
      }
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.before, 'trust-flag trust-ai,trust-flag trust-observed');
    assert.strictEqual(out.after, out.before, 'recording a decision changed an evidence class');
  });

  it('the subject id is never composed in the client', () => {
    const section = stripProse(attentionSectionSource());
    // The one place it comes from is the server's own reading.
    assert.ok(/item\.subject_id/.test(section), 'the read shape is not used at all; this check would prove nothing');
    assert.ok(!/producer\s*\+/.test(section), 'the client concatenates the producer into something');
    assert.ok(!/\+\s*[A-Za-z_$.]*\.producer/.test(section), 'the client concatenates the producer into something');
    assert.ok(!/\.item_id\s*\+|\+\s*[A-Za-z_$.]*\.item_id/.test(section), 'the client concatenates the item id into something');
    assert.ok(!/'item:'/.test(section) && !/"item:"/.test(section), 'the client spells the subject prefix itself');
  });

  it('nothing but the field and localStorage can fill the actor', () => {
    const section = stripProse(attentionSectionSource());
    assert.ok(!/actorEl\.value\s*=[^=]/.test(section), 'the client assigns the actor field a value of its own');
    assert.ok(!/actor:\s*'[^']/.test(section), 'a literal actor is sent');
    assert.ok(!/actor\s*=\s*'[^']/.test(section), 'a literal actor is assigned');
    assert.ok(!/\bprocess\b|navigator\.|projectName|git/.test(section), 'the actor could be inferred from something');
    // The two sources, named.
    assert.match(section, /localStorage\.getItem\(DECISION_ACTOR_KEY\)/);
    assert.match(section, /actorEl\.value/);
  });
});

// ---------------------------------------------------------------------------
// 12. two named surfaces, and a round trip that loses nothing (T-0514)
// ---------------------------------------------------------------------------

// Two current items in the group, plus the two populations the inbox does not
// show by default: a suppressed one and a superseded revision. Both of those are
// in NEEDS_DECISION as well, and neither is waiting for anybody — a count that
// included them would be counting records rather than what a person can act on.
function needsDecisionPopulation() {
  const items = wireItems([
    envelopeItem({ item_id: 'first' }, { category: 'needs-decision' }),
    envelopeItem({ item_id: 'second' }, { category: 'needs-decision' }),
    envelopeItem({ item_id: 'quiet' }, { category: 'suppressed' }),
    envelopeItem({ item_id: 'old' }, { category: 'needs-decision' }),
    envelopeItem({ item_id: 'old', statement: 'a later revision' }, { category: 'needs-decision' }),
    envelopeItem({ item_id: 'fyi' }, { category: 'informational' }),
  ]);
  assert.strictEqual(items.filter((i) => i.attention.group === 'NEEDS_DECISION').length, 4);
  assert.strictEqual(items.filter((i) => i.current === false).length, 1);
  return items;
}

const NAV = `
  function nav() {
    return {
      boardLabel: document.getElementById('view-board-label').textContent,
      attentionLabel: document.getElementById('view-attention-label').textContent,
      boardMark: document.getElementById('view-board-mark').textContent,
      attentionMark: document.getElementById('view-attention-mark').textContent,
      boardPressed: document.getElementById('open-board').getAttribute('aria-pressed'),
      attentionPressed: document.getElementById('open-items').getAttribute('aria-pressed'),
      boardName: document.getElementById('open-board').getAttribute('aria-label'),
      attentionName: document.getElementById('open-items').getAttribute('aria-label'),
      badge: document.getElementById('attention-badge').textContent,
      badgeHidden: document.getElementById('attention-badge').hidden === true
    };
  }
`;

describe('the nav names both surfaces and counts what needs a decision (T-0514)', () => {
  it('both surfaces are named, and the current one says so in words, not only in colour', async () => {
    const { result } = await runAsync(
      `(async function () {
        ${NAV}
        await new Promise(function (r) { setTimeout(r, 0); });
        var onBoard = nav();
        showView('attention');
        await new Promise(function (r) { setTimeout(r, 0); });
        return JSON.stringify({ onBoard: onBoard, onAttention: nav() });
      })()`,
      { items: [] }
    );
    const out = JSON.parse(result);
    // Two names, both on screen on both surfaces: neither is the one you have to
    // already know about (the track's defect 9).
    assert.strictEqual(out.onBoard.boardLabel, 'Tasks');
    assert.strictEqual(out.onBoard.attentionLabel, 'Attention');
    assert.strictEqual(out.onAttention.boardLabel, 'Tasks');
    assert.strictEqual(out.onAttention.attentionLabel, 'Attention');
    // Three signals for "current", of which colour is not one: the marker, the
    // accessible name, and aria-pressed.
    assert.strictEqual(out.onBoard.boardMark, '▸');
    assert.strictEqual(out.onBoard.attentionMark, '');
    assert.strictEqual(out.onAttention.attentionMark, '▸');
    assert.strictEqual(out.onAttention.boardMark, '');
    assert.strictEqual(out.onBoard.boardName, 'Tasks, the view you are on');
    assert.strictEqual(out.onBoard.attentionName, 'Attention');
    assert.strictEqual(out.onAttention.attentionName, 'Attention, the view you are on');
    assert.deepStrictEqual([out.onBoard.boardPressed, out.onBoard.attentionPressed], ['true', 'false']);
    assert.deepStrictEqual([out.onAttention.boardPressed, out.onAttention.attentionPressed], ['false', 'true']);
  });

  it('the names are translated in all three languages, and no dictionary draws a key name', async () => {
    const { result } = await runAsync(
      `(async function () {
        ${NAV}
        var out = {};
        ['en', 'ru', 'ja'].forEach(function (l) {
          setLang(l);
          out[l] = nav();
        });
        return JSON.stringify(out);
      })()`,
      { items: [] }
    );
    const out = JSON.parse(result);
    for (const l of ['en', 'ru', 'ja']) {
      for (const value of [out[l].boardLabel, out[l].attentionLabel, out[l].boardName]) {
        assert.ok(value, `${l} drew nothing on the switch`);
        assert.ok(!/^view_/.test(value), `${l} drew the key name "${value}" instead of a translation`);
      }
    }
    assert.notStrictEqual(out.ru.boardLabel, out.en.boardLabel, 'ru was never translated');
    assert.notStrictEqual(out.ja.boardLabel, out.en.boardLabel, 'ja was never translated');
    assert.notStrictEqual(out.ru.boardName, out.ru.boardLabel, 'ru says nothing about which view is current');
  });

  it("the count is the server's NEEDS_DECISION group, minus what the inbox does not show", async () => {
    const { result } = await runAsync(
      `(async function () {
        ${NAV}
        await new Promise(function (r) { setTimeout(r, 0); });
        return JSON.stringify({ nav: nav(), counted: attentionNeedsDecisionCount(), cached: externalItemsCache.length });
      })()`,
      { items: needsDecisionPopulation() }
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.cached, 6, 'the store was not read whole');
    // Four records are in the group; the suppressed one and the superseded
    // revision are not waiting for anybody.
    assert.strictEqual(out.counted, 3);
    assert.strictEqual(out.nav.badge, '3');
    assert.strictEqual(out.nav.badgeHidden, false);
    assert.match(out.nav.attentionName, /3 awaiting a decision/);
  });

  it('the group is read as the server derived it, and no category is turned into one here', () => {
    const section = stripProse(attentionSectionSource());
    assert.match(section, /item\.attention\.group === ATTENTION_NEEDS_DECISION/, 'the count does not read the derived group');
    // The same rule the whole section already follows, restated for the count:
    // a category string appearing here would be a second, private group table.
    for (const category of ['needs-decision', 'worth-reviewing', 'informational', 'suppressed']) {
      // The quoted form: the group KEYS ('attention_group_informational') carry
      // the word as part of a dictionary key, which is a label for a group the
      // server derived and not a mapping of a producer's category.
      assert.ok(!section.includes(`'${category}'`), `the page maps the category "${category}" itself`);
      assert.ok(!section.includes(`"${category}"`), `the page maps the category "${category}" itself`);
    }
  });

  it('nothing at all is on the nav when nothing needs a decision', async () => {
    const { result } = await runAsync(
      `(async function () {
        ${NAV}
        await new Promise(function (r) { setTimeout(r, 0); });
        return JSON.stringify(nav());
      })()`,
      { items: wireItems([envelopeItem({ item_id: 'fyi' }, { category: 'informational' })]) }
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.badge, '', 'a zero was drawn where nothing should be');
    assert.strictEqual(out.badgeHidden, true, 'the empty count is out of sight but still in the accessibility tree');
    assert.strictEqual(out.attentionName, 'Attention', 'the accessible name announced a count of nothing');
  });

  it('the count follows the store on the frame the board already gets, with no stream of its own', async () => {
    const box = await runAsync(
      `(async function () {
        ${NAV}
        await new Promise(function (r) { setTimeout(r, 0); });
        return JSON.stringify(nav());
      })()`,
      { items: [] }
    );
    assert.strictEqual(JSON.parse(box.result).badge, '', 'the empty store put something on the nav');
    // The store gains an item that needs a decision, and the page is told the
    // only way it is ever told: the `changed` frame it already receives.
    box.state.items = needsDecisionPopulation();
    const after = await runInSandbox(
      '',
      box.sandbox,
      `(async function () {
        onBoardEvent('changed');
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        return JSON.stringify({
          view: currentView,
          badge: document.getElementById('attention-badge').textContent,
          hidden: document.getElementById('attention-badge').hidden === true,
          streams: eventSources.length
        });
      })()`
    );
    const out = JSON.parse(after);
    assert.strictEqual(out.view, 'board', 'the frame moved the person off the task board');
    assert.strictEqual(out.badge, '3', 'the count did not follow the store while TASKS was showing');
    assert.strictEqual(out.hidden, false);
    // The board's own stream, and no second one: the page opens exactly one
    // EventSource at load and the count rides the frames it already delivers.
    assert.strictEqual(out.streams, 1, 'the count opened an EventSource of its own');
  });
});

// ---------------------------------------------------------------------------
// the count can be discharged (T-0536, track D.15, which amends D.3)
// ---------------------------------------------------------------------------

// Two current items, both in NEEDS_DECISION and nothing else: the smallest
// population in which the nav and the group heading can legitimately disagree.
function decisionPair() {
  const items = wireItems([
    envelopeItem({ item_id: 'first' }, { category: 'needs-decision' }),
    envelopeItem({ item_id: 'second' }, { category: 'needs-decision' }),
  ]);
  assert.strictEqual(items.filter((i) => i.attention.group === 'NEEDS_DECISION').length, 2);
  return items;
}

/**
 * The subject the SERVER read off one of these items. Never composed here: a
 * fixture that built its own subject id would make every assertion below about
 * two strings this file wrote matching each other rather than about the page
 * pairing a record with an item (T-0182).
 */
function subjectOf(items, itemId) {
  const item = items.find((i) => i.item_id === itemId && i.current !== false);
  assert.ok(item && item.subject_id, `the store gave no subject id for ${itemId}`);
  return { kind: 'item', id: item.subject_id };
}

/**
 * The number the GROUP HEADING draws, read out of the inbox the page actually
 * built. Read from the markup rather than through a selector because the fake
 * DOM does not resolve a descendant one — and the markup is what a person sees.
 */
function headingCount(html, group) {
  const at = html.indexOf(`data-attention-group="${group}"`);
  assert.ok(at !== -1, `the inbox drew no ${group} group at all`);
  const found = /<span class="count">(\d+)<\/span>/.exec(html.slice(at));
  assert.ok(found, `the ${group} heading drew no count`);
  return found[1];
}

describe('the nav counts what still needs a person, not what the producer filed (T-0536, D.15)', () => {
  // THE PAIR IS THE TEST. Either number alone can be made right by breaking the
  // other one: a nav that counts membership agrees with the heading, and so
  // does a heading rewritten to count undecided items. They are asserted
  // together, on one drawing, so neither can drift into the other.
  it('the badge reads 1 and the NEEDS DECISION heading still reads 2, on the same board', async () => {
    const items = decisionPair();
    const { result } = await runAsync(
      inView(`
        ${NAV}
        var inbox = document.getElementById('attention').innerHTML;
        return JSON.stringify({
          nav: nav(),
          inbox: inbox,
          cards: (inbox.match(/data-attention-index=/g) || []).length,
          decidedBadges: (inbox.match(/attention-decision-badge type-approve/g) || []).length,
          undecidedBadges: (inbox.match(/attention-decision-badge none/g) || []).length
        });
      `),
      {
        items,
        decisions: [decisionRecord({ subject: subjectOf(items, 'first'), type: 'approve', actor: 'Mira Okonkwo' })],
      }
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.nav.badge, '1', 'the nav still counts an item that has already been decided');
    assert.strictEqual(
      headingCount(out.inbox, 'NEEDS_DECISION'),
      '2',
      "the group heading stopped counting the producer's own category"
    );
    assert.match(out.nav.attentionName, /1 awaiting a decision/, 'the words on the nav disagree with the badge');
    // Nothing is hidden, moved or removed: both cards are on the surface, and
    // the decided one still says who decided it.
    assert.strictEqual(out.cards, 2, 'a decided item was taken off the inbox');
    assert.strictEqual(out.decidedBadges, 1, 'the decided card lost the badge that says so');
    assert.strictEqual(out.undecidedBadges, 1, 'the undecided card no longer says it has no decision');
  });

  // One case each. A loop that ran approve alone and let it stand for three
  // would be exactly the "semantic weight per type" D.15 forbids, unmeasured.
  for (const type of ['approve', 'reject', 'note']) {
    it(`a recorded ${type} discharges the count, like the other two`, async () => {
      const items = decisionPair();
      const { result } = await runAsync(
        inView(`${NAV} return JSON.stringify(nav());`),
        { items, decisions: [decisionRecord({ subject: subjectOf(items, 'first'), type })] }
      );
      assert.strictEqual(JSON.parse(result).badge, '1', `a recorded ${type} left the count where it was`);
    });
  }

  it('a record of a type this build does not know discharges nothing', async () => {
    const items = decisionPair();
    const { result } = await runAsync(
      inView(`${NAV} return JSON.stringify(nav());`),
      { items, decisions: [unknownTypeRecord({ subject: subjectOf(items, 'first') })] }
    );
    // Not a decision type, so not a decision — the same rule currentDecisionOf()
    // already applies to the box in the detail.
    assert.strictEqual(JSON.parse(result).badge, '2', 'a word this build cannot read was counted as a decision');
  });

  it('a decision recorded here lowers the badge, and the last one takes it away entirely', async () => {
    const items = decisionPair();
    const { result, state } = await runAsync(
      inView(`
        ${NAV}
        var before = nav();
        async function decide(index) {
          var overlay = openAttentionDetail(index);
          var panel = overlay.querySelector('.panel');
          panel.querySelector('[data-attention-actor]').value = 'Dana';
          panel.querySelector('[data-attention-reason]').value = 'looked at it';
          await submitDecision(overlay, 'approve');
          closeTop();
          return nav();
        }
        var afterFirst = await decide(0);
        var afterSecond = await decide(1);
        return JSON.stringify({ before: before, afterFirst: afterFirst, afterSecond: afterSecond });
      `),
      { items }
    );
    const out = JSON.parse(result);
    assert.strictEqual(state.posts.length, 2, 'the decisions were refused, so nothing was discharged');
    assert.strictEqual(out.before.badge, '2', 'the board did not start with two items needing a decision');
    assert.strictEqual(out.afterFirst.badge, '1', 'recording a decision did not lower the badge');
    // ABSENT, not a zero and not a dot: the third state of the nav is nothing
    // at all, and this is the path that has to reach it.
    assert.strictEqual(out.afterSecond.badge, '', 'the last decision left a number on the nav');
    assert.strictEqual(out.afterSecond.badgeHidden, true, 'the discharged count is out of sight but still announced');
    // The name says which surface it is and nothing else: no count is appended
    // to it once there is none to announce.
    assert.strictEqual(
      out.afterSecond.attentionName,
      'Attention, the view you are on',
      'the tab still claims something needs a decision'
    );
  });

  it('a later revision of a decided item stays discharged (D.15)', async () => {
    // The decision is recorded against the SUBJECT id, which both revisions of
    // one item_id share. Making a new revision re-open the count would be a
    // change to decision-store semantics, which the track puts out of scope.
    const items = wireItems([
      envelopeItem({ item_id: 'first' }, { category: 'needs-decision' }),
      envelopeItem({ item_id: 'first', statement: 'a later revision' }, { category: 'needs-decision' }),
    ]);
    assert.strictEqual(items.filter((i) => i.current === false).length, 1, 'the store did not supersede the first revision');
    const { result } = await runAsync(
      inView(`${NAV} return JSON.stringify(nav());`),
      { items, decisions: [decisionRecord({ subject: subjectOf(items, 'first'), type: 'approve' })] }
    );
    assert.strictEqual(JSON.parse(result).badge, '', 'a new revision re-opened a decision that had been made');
  });

  it('what the inbox does not show is still not counted, decided or not', async () => {
    // The two populations the count already excluded — a suppressed item and a
    // superseded revision — with a decision on one of the three that remain.
    const items = needsDecisionPopulation();
    const { result } = await runAsync(
      inView(`${NAV} return JSON.stringify({ nav: nav(), counted: attentionNeedsDecisionCount(), cached: externalItemsCache.length });`),
      { items, decisions: [decisionRecord({ subject: subjectOf(items, 'first'), type: 'note' })] }
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.cached, 6, 'the store was not read whole');
    // Four are in the group; the suppressed one and the superseded revision were
    // never counted, and one of the remaining three has now been decided.
    assert.strictEqual(out.counted, 2);
    assert.strictEqual(out.nav.badge, '2');
  });

  /**
   * THE FLICKER, which is the failure mode of this exact change: the badge is
   * painted on the TASKS path, where the decisions were not read at all before
   * this card. A count that reads a cache still being filled says 2 first and 1
   * a moment later — a wrong number on the way to the right one, which is worse
   * than the stale number this card removes.
   *
   * Sampled on every tick from the moment the page starts, with the start-up
   * load still in flight, so an implementation that fetches the decisions late
   * or separately is caught in the act rather than judged by its resting state.
   */
  it('the badge is never wrong on the way to being right, on the TASKS path', async () => {
    const items = decisionPair();
    const { result } = await runAsync(
      `(async function () {
        var samples = [];
        function sample() { samples.push(document.getElementById('attention-badge').textContent); }
        sample();
        for (var i = 0; i < 8; i++) {
          await new Promise(function (r) { setTimeout(r, 0); });
          sample();
        }
        return JSON.stringify({ view: currentView, samples: samples });
      })()`,
      {
        items,
        decisions: [decisionRecord({ subject: subjectOf(items, 'first'), type: 'approve' })],
      }
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.view, 'board', 'the samples were taken on the wrong surface');
    assert.strictEqual(out.samples[out.samples.length - 1], '1', 'the count never settled on what needs a person');
    assert.ok(
      out.samples.every((s) => s === '' || s === '1'),
      `the badge showed a number it had to take back: ${JSON.stringify(out.samples)}`
    );
  });

  it('a decision store that cannot be read is said with the mark, never with a count', async () => {
    // The count is a fact about both stores now, so a failure to read either of
    // them means the board does not know the number — and T-0526's rule is that
    // it says so rather than drawing a figure it cannot stand behind.
    const items = decisionPair();
    const { result } = await runAsync(
      `(async function () {
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        return JSON.stringify({
          badge: document.getElementById('attention-badge').textContent,
          hidden: document.getElementById('attention-badge').hidden === true,
          unknown: document.getElementById('attention-badge').classList.contains('unknown'),
          name: document.getElementById('open-items').getAttribute('aria-label')
        });
      })()`,
      { items, decisionStatus: 403 }
    );
    const out = JSON.parse(result);
    assert.ok(!/[0-9]/.test(out.badge), `the board drew a count it could not stand behind: "${out.badge}"`);
    assert.strictEqual(out.unknown, true, 'the unreadable decision store was drawn as a known state');
    assert.strictEqual(out.hidden, false, 'the mark is in the tree but off the screen');
    assert.match(out.name, /could not read/, 'the tab does not say what the board could not do');
  });
});

// ---------------------------------------------------------------------------
// the heading reconciles with the nav (T-0542, track D.16, which follows D.15)
// ---------------------------------------------------------------------------

/**
 * `n` current items, all in NEEDS_DECISION, through the real store. The size is
 * the point: D.16 exists because the two numbers reconcile on two items only by
 * accident — both cards happen to be on screen — and stop reconciling at twenty,
 * where the decided ones are below the fold.
 */
function needsDecisionGroup(n) {
  const items = wireItems(
    Array.from({ length: n }, (_, i) =>
      envelopeItem({ item_id: `item-${i}`, statement: `something happened ${i}` }, { category: 'needs-decision' })
    )
  );
  assert.strictEqual(items.filter((i) => i.attention.group === 'NEEDS_DECISION').length, n);
  return items;
}

/** A decision on each of the first `n` of them, as GET /api/decision answers. */
function decisionsOnFirst(items, n) {
  return items
    .slice(0, n)
    .map((item, i) => decisionRecord({ subject: subjectOf(items, item.item_id), type: ['approve', 'reject', 'note'][i % 3] }));
}

/** The whole heading of one group, from its class to the close of its <h3>. */
function headingHtml(html, group) {
  const at = html.indexOf(`data-attention-group="${group}"`);
  assert.ok(at !== -1, `the inbox drew no ${group} group at all`);
  const rest = html.slice(at);
  const open = rest.indexOf('attention-group-head');
  const close = rest.indexOf('</h3>', open);
  assert.ok(open !== -1 && close !== -1, `the ${group} heading has no <h3> to read`);
  return rest.slice(open, close);
}

/** The second number the heading draws, or null when it draws none. */
function headingUndecided(html, group) {
  const found = /<span class="count-undecided">([^<]*)<\/span>/.exec(headingHtml(html, group));
  return found ? found[1] : null;
}

const INBOX = `
  function inbox() {
    return {
      html: document.getElementById('attention').innerHTML,
      badge: document.getElementById('attention-badge').textContent,
      badgeHidden: document.getElementById('attention-badge').hidden === true,
      attentionName: document.getElementById('open-items').getAttribute('aria-label')
    };
  }
`;

describe('the NEEDS DECISION heading says what the nav says, and nothing extra when there is nothing to say (T-0542, D.16)', () => {
  it('twenty in the group with three undecided: the heading carries both numbers and the badge reads 3', async () => {
    // THE CASE THE CARD EXISTS FOR. T-0536 measured two items and reported that
    // the numbers reconcile only because both cards are on screen; at twenty
    // the seventeen decided ones are below the fold, so the heading has to
    // carry the reconciliation itself.
    const items = needsDecisionGroup(20);
    const { result } = await runAsync(inView(`${INBOX} return JSON.stringify(inbox());`), {
      items,
      decisions: decisionsOnFirst(items, 17),
    });
    const out = JSON.parse(result);
    assert.strictEqual(headingCount(out.html, 'NEEDS_DECISION'), '20', 'the heading stopped counting group membership');
    assert.strictEqual(headingUndecided(out.html, 'NEEDS_DECISION'), '3 undecided', 'the heading explains nothing');
    assert.strictEqual(out.badge, '3', 'the nav counts something other than what still needs a person');
    // Nothing is regrouped and nothing is hidden: all twenty are still drawn.
    assert.strictEqual((out.html.match(/data-attention-index=/g) || []).length, 20, 'a decided item left the inbox');
  });

  it('every member undecided: the heading states only the membership count', async () => {
    const { result } = await runAsync(inView(`${INBOX} return JSON.stringify(inbox());`), {
      items: needsDecisionGroup(20),
    });
    const out = JSON.parse(result);
    assert.strictEqual(headingCount(out.html, 'NEEDS_DECISION'), '20');
    assert.strictEqual(
      headingUndecided(out.html, 'NEEDS_DECISION'),
      null,
      'the heading repeated its own number as a second figure'
    );
    // Not vacuous: the two numbers really are equal here, and the badge says so.
    assert.strictEqual(out.badge, '20');
  });

  it('every member decided: the heading keeps its membership count and the nav badge is absent, not zero', async () => {
    const items = needsDecisionGroup(3);
    const { result } = await runAsync(inView(`${INBOX} return JSON.stringify(inbox());`), {
      items,
      decisions: decisionsOnFirst(items, 3),
    });
    const out = JSON.parse(result);
    assert.strictEqual(headingCount(out.html, 'NEEDS_DECISION'), '3', 'the discharged group lost its members');
    // The zero belongs HERE and not on the nav: it is what says the section is
    // finished, which is the one thing an absent badge cannot say.
    assert.strictEqual(headingUndecided(out.html, 'NEEDS_DECISION'), '0 undecided');
    assert.strictEqual(out.badge, '', 'the discharged count drew a zero on the nav');
    assert.strictEqual(out.badgeHidden, true, 'the discharged count is out of sight but still announced');
  });

  /**
   * THE PROOF THAT THERE IS ONE RULE AND NOT TWO. The discharge predicate is cut
   * out of attentionUndecidedCount() in a copy of the page, and the two numbers
   * are read again: if the heading held its own copy of "what counts as
   * decided", one of them would stay where it was.
   */
  it('the heading and the badge come from one implementation: removing the discharge moves both', async () => {
    const items = needsDecisionGroup(20);
    const decisions = decisionsOnFirst(items, 17);
    const PREDICATE = '!attentionOwnDecisionOf(e.item, decisions)';
    assert.strictEqual(
      UI_SRC.split(PREDICATE).length - 1,
      1,
      'the discharge rule is not written exactly once — which is the defect this case exists to catch'
    );
    const mutated = UI_SRC.replace(PREDICATE, 'true');

    async function read(src) {
      const { sandbox } = boardSandbox({ items, decisions });
      return JSON.parse(await runInSandbox(src, sandbox, inView(`${INBOX} return JSON.stringify(inbox());`)));
    }
    const before = await read(UI_SRC);
    const after = await read(mutated);

    assert.strictEqual(before.badge, '3');
    assert.strictEqual(headingUndecided(before.html, 'NEEDS_DECISION'), '3 undecided');
    // ONE edit, BOTH numbers: the badge now counts everything, and the heading's
    // second number goes away because it has become equal to the first.
    assert.strictEqual(after.badge, '20', 'the nav count did not come through the rule that was cut');
    assert.strictEqual(
      headingUndecided(after.html, 'NEEDS_DECISION'),
      null,
      "the heading's second number survived the removal of the rule it is supposed to be built on"
    );
    assert.strictEqual(headingCount(after.html, 'NEEDS_DECISION'), '20', 'membership is not what the mutation touched');
  });

  it('the other three groups draw the heading they always drew, decided members or not', async () => {
    const items = wireItems([
      envelopeItem({ item_id: 'decide' }, { category: 'needs-decision' }),
      envelopeItem({ item_id: 'review' }, { category: 'worth-reviewing' }),
      envelopeItem({ item_id: 'fyi' }, { category: 'informational' }),
      envelopeItem({ item_id: 'odd' }, { category: 'a-category-nobody-named' }),
    ]);
    // A decision on one of the OTHER groups: the second number is a
    // NEEDS_DECISION affair, and a decided informational item must not grow one
    // on a heading with no nav count behind it.
    const { result } = await runAsync(inView(`${INBOX} return JSON.stringify(inbox());`), {
      items,
      decisions: [decisionRecord({ subject: subjectOf(items, 'fyi'), type: 'note' })],
    });
    const out = JSON.parse(result);
    for (const group of ['WORTH_REVIEWING', 'INFORMATIONAL', 'UNCATEGORISED']) {
      assert.strictEqual(headingUndecided(out.html, group), null, `${group} grew a second number it has no use for`);
      assert.strictEqual(headingCount(out.html, group), '1', `${group} lost its own count`);
    }
    assert.strictEqual(headingUndecided(out.html, 'NEEDS_DECISION'), null, 'the undecided member reads as decided');
    // Not vacuous: the one group that does carry a second number still grows one
    // on the same population, once its own member is answered.
    const decided = await runAsync(inView(`${INBOX} return JSON.stringify(inbox());`), {
      items,
      decisions: [decisionRecord({ subject: subjectOf(items, 'decide'), type: 'approve' })],
    });
    assert.strictEqual(headingUndecided(JSON.parse(decided.result).html, 'NEEDS_DECISION'), '0 undecided');
  });

  it('an empty NEEDS DECISION section still draws its zero, and no second number beside it', async () => {
    const { result } = await runAsync(inView(`${INBOX} return JSON.stringify(inbox());`), {
      items: wireItems([envelopeItem({ item_id: 'fyi' }, { category: 'informational' })]),
    });
    const out = JSON.parse(result);
    assert.strictEqual(headingCount(out.html, 'NEEDS_DECISION'), '0', 'the empty section stopped saying it is empty');
    assert.strictEqual(headingUndecided(out.html, 'NEEDS_DECISION'), null, 'an empty section said "0 undecided" as well');
  });

  it("the heading's second number is translated in all three languages, and none of them draws a key name", async () => {
    const items = needsDecisionGroup(4);
    const { result } = await runAsync(
      inView(`
        var out = {};
        ['en', 'ru', 'ja'].forEach(function (l) {
          setLang(l);
          renderAttention();
          out[l] = document.getElementById('attention').innerHTML;
        });
        return JSON.stringify(out);
      `),
      { items, decisions: decisionsOnFirst(items, 3) }
    );
    const out = JSON.parse(result);
    const drawn = {};
    for (const l of ['en', 'ru', 'ja']) {
      drawn[l] = headingUndecided(out[l], 'NEEDS_DECISION');
      assert.ok(drawn[l], `${l} drew no second number at all`);
      assert.ok(!/attention_/.test(drawn[l]), `${l} drew the key name "${drawn[l]}" instead of a translation`);
      assert.match(drawn[l], /1/, `${l} drew a second number without the number in it`);
    }
    assert.strictEqual(drawn.en, '1 undecided');
    assert.notStrictEqual(drawn.ru, drawn.en, 'ru was never translated');
    assert.notStrictEqual(drawn.ja, drawn.en, 'ja was never translated');
  });
});

// ---------------------------------------------------------------------------
// a check that could not be made is not a yes (T-0547, track D.17)
// ---------------------------------------------------------------------------

/**
 * Three current NEEDS_DECISION items, two of them from DIFFERENT producers
 * carrying ONE item_id. A decision names the bare id (server/decisions.js,
 * itemSubjectId), so a record against that id belongs to neither of the two in
 * particular — which is what the server reports as `subject_ambiguous`, and
 * what the third item is here to contrast with.
 *
 * The flag is ASSERTED off the real reader rather than written into a fixture:
 * a hand-built item could carry `subject_ambiguous: true` by itself and every
 * assertion below would then be about this file agreeing with itself (T-0182).
 */
function ambiguousTrio() {
  const items = wireItems([
    envelopeItem(
      { producer: 'producer-alpha', item_id: 'shared-id-1', statement: 'alpha asks whether to release the batch' },
      { category: 'needs-decision' }
    ),
    envelopeItem(
      { producer: 'producer-gamma', item_id: 'gamma-1', statement: 'gamma asks whether to extend the deadline' },
      { category: 'needs-decision' }
    ),
    envelopeItem(
      { producer: 'producer-beta', item_id: 'shared-id-1', statement: 'beta asks whether to cancel the shipment' },
      { category: 'needs-decision' }
    ),
  ]);
  assert.deepStrictEqual(
    items.filter((i) => i.subject_ambiguous === true).map((i) => i.producer).sort(),
    ['producer-alpha', 'producer-beta'],
    'the server no longer reports the ambiguity this whole section is about'
  );
  assert.strictEqual(items.filter((i) => i.attention.group === 'NEEDS_DECISION').length, 3);
  return items;
}

/** The two decisions of that story: one against the shared id, one against gamma's. */
function trioDecisions(items) {
  return [
    decisionRecord({ subject: subjectOf(items, 'shared-id-1'), type: 'approve', actor: 'Mira Okonkwo' }),
    decisionRecord({ subject: subjectOf(items, 'gamma-1'), type: 'approve', actor: 'Rowan Vale' }),
  ];
}

/** One card of the drawn inbox, found by something only that card says. */
function cardWith(html, needle) {
  const found = html
    .split('<button type="button" class="attention-card"')
    .slice(1)
    .map((c) => c.slice(0, c.indexOf('</button>')))
    .filter((c) => c.includes(needle));
  assert.strictEqual(found.length, 1, `"${needle}" is not on exactly one card`);
  return found[0];
}

describe('an item the board cannot match a decision to is not decided, and is not discharged (T-0547, D.17)', () => {
  // THE CASE THE CARD EXISTS FOR, and the worst defect of the track: the board
  // drew `Approve Mira Okonkwo` on an item she never saw, and took BOTH items
  // out of the count — so the nav said nothing needed a person while one item
  // had no decision of its own and, correctly, could not be given one.
  it("a decision against a shared id is neither card's own, and discharges neither", async () => {
    const items = ambiguousTrio();
    const { result } = await runAsync(inView(`${INBOX} return JSON.stringify(inbox());`), {
      items,
      decisions: trioDecisions(items),
    });
    const out = JSON.parse(result);

    for (const producer of ['alpha', 'beta']) {
      const card = cardWith(out.html, `producer-${producer}`);
      assert.ok(
        !/attention-decision-badge type-/.test(card),
        `${producer}'s card still claims a decision that was recorded against another producer's item`
      );
      assert.match(card, /no decision yet/, `${producer}'s card no longer says it has no decision of its own`);
      // Nothing is hidden: the record matching the id is still drawn, in the
      // words the detail already uses for it.
      assert.match(card, /Mira Okonkwo/, `${producer}'s card dropped the record instead of qualifying it`);
      assert.match(card, /may belong to another item carrying this id/, `${producer}'s card shows the record unqualified`);
    }

    // THE CONTROL. An unambiguous item with a decision of its own is untouched
    // — without this the same numbers could be produced by switching the whole
    // behaviour off.
    const gamma = cardWith(out.html, 'producer-gamma');
    assert.match(gamma, /attention-decision-badge type-approve/, 'the unambiguous decided card lost the badge that says so');
    assert.match(gamma, /Rowan Vale/);
    assert.ok(!/may belong to another item/.test(gamma), 'an unambiguous record was qualified as if it were doubtful');

    assert.strictEqual(out.badge, '2', 'the nav still discharges an item by a decision that may not be its own');
    assert.strictEqual(headingCount(out.html, 'NEEDS_DECISION'), '3', 'the group stopped counting its membership');
    assert.strictEqual(headingUndecided(out.html, 'NEEDS_DECISION'), '2 undecided', 'the heading disagrees with the nav');
    assert.match(out.attentionName, /2 awaiting a decision/, 'the words on the nav disagree with the badge');
    // Nothing is moved and nothing is hidden: all three are still on the surface.
    assert.strictEqual((out.html.match(/data-attention-index=/g) || []).length, 3, 'an item left the inbox');
  });

  // The brief's own scenario, on the smallest store that can hold it. The
  // heading draws its membership count ALONE here, because with both members
  // undecided the second number would only repeat the first — D.16's
  // "absent when it adds nothing", which this card must not break. The badge is
  // where the change shows at this size, and it moves from 0 (absent) to 2.
  it('two items, one shared id, one decision: the badge reads 2 and the heading reads 2', async () => {
    const items = wireItems([
      envelopeItem({ producer: 'producer-alpha', item_id: 'shared-id-1' }, { category: 'needs-decision' }),
      envelopeItem({ producer: 'producer-beta', item_id: 'shared-id-1' }, { category: 'needs-decision' }),
    ]);
    assert.ok(items.every((i) => i.subject_ambiguous === true), 'the server no longer reports the ambiguity');
    const { result } = await runAsync(inView(`${INBOX} return JSON.stringify(inbox());`), {
      items,
      decisions: [decisionRecord({ subject: subjectOf(items, 'shared-id-1'), type: 'approve', actor: 'Mira Okonkwo' })],
    });
    const out = JSON.parse(result);
    assert.strictEqual(out.badge, '2', 'the two undecidable items are still counted as handled');
    assert.strictEqual(out.badgeHidden, false, 'the badge that should read 2 is off the screen');
    assert.strictEqual(headingCount(out.html, 'NEEDS_DECISION'), '2');
    assert.strictEqual(
      headingUndecided(out.html, 'NEEDS_DECISION'),
      null,
      'the heading repeated its own number as a second figure'
    );
  });

  /**
   * THE PROOF THAT THE CARD AND THE COUNT READ ONE ANSWER. The ambiguity check
   * is cut out of attentionOwnDecisionOf() in a copy of the page, and both
   * surfaces are read again: the defect comes back on the card AND on the nav
   * from that one edit, which is what says neither of them holds a second copy
   * of "does this item have a decision".
   */
  it('one reader answers both surfaces: cutting the ambiguity check brings the defect back to both', async () => {
    const items = ambiguousTrio();
    const decisions = trioDecisions(items);
    const CHECK = 'if (item.subject_ambiguous === true) return null;';
    assert.strictEqual(
      UI_SRC.split(CHECK).length - 1,
      1,
      'the ambiguity check is not written exactly once in the page — the duplication this case exists to catch'
    );
    const mutated = UI_SRC.replace(CHECK, '');

    async function read(src) {
      const { sandbox } = boardSandbox({ items, decisions });
      return JSON.parse(await runInSandbox(src, sandbox, inView(`${INBOX} return JSON.stringify(inbox());`)));
    }
    const before = await read(UI_SRC);
    const after = await read(mutated);

    assert.strictEqual(before.badge, '2');
    assert.ok(!/attention-decision-badge type-/.test(cardWith(before.html, 'producer-beta')));
    // ONE edit, BOTH surfaces: beta's card asserts Mira's approval again and
    // the nav badge goes empty, which is the measured defect exactly.
    assert.match(
      cardWith(after.html, 'producer-beta'),
      /attention-decision-badge type-approve/,
      "the card did not come through the check that was cut, so it holds a rule of its own"
    );
    assert.strictEqual(after.badge, '', 'the nav count did not come through the check that was cut');
    assert.strictEqual(headingCount(after.html, 'NEEDS_DECISION'), '3', 'membership is not what the mutation touched');
  });

  it('the qualifier on the card is translated in all three languages, and none draws a key name', async () => {
    const items = ambiguousTrio();
    const { result } = await runAsync(
      inView(`
        var out = {};
        ['en', 'ru', 'ja'].forEach(function (l) {
          setLang(l);
          renderAttention();
          out[l] = document.getElementById('attention').innerHTML;
        });
        return JSON.stringify(out);
      `),
      { items, decisions: trioDecisions(items) }
    );
    const out = JSON.parse(result);
    const said = {
      en: 'may belong to another item carrying this id',
      ru: 'возможно, относится к другому элементу с тем же идентификатором',
      ja: '同じIDを持つ別のアイテムのものである可能性があります',
    };
    for (const lang of ['en', 'ru', 'ja']) {
      const card = cardWith(out[lang], 'producer-beta');
      assert.ok(card.includes(said[lang]), `${lang} does not qualify the record on the card`);
      assert.ok(!/attention_decision_maybe_other/.test(card), `${lang} drew the key name instead of a translation`);
    }
  });

  // The half that was already right, held here so that a later change to the
  // card cannot quietly take it with it: the detail refuses to record and says
  // why, on the very item whose card now says it has no decision of its own.
  it('the detail still withholds the controls for that item, and still says why', () => {
    const items = ambiguousTrio();
    const beta = items.find((i) => i.producer === 'producer-beta');
    const html = run(`attentionDetailHtml(${JSON.stringify(beta)}, ${JSON.stringify(trioDecisions(items))})`).result;
    assert.ok(!html.includes('data-attention-submit'), 'a submit control appeared for an ambiguous subject');
    assert.ok(!html.includes('data-attention-form'), 'a form appeared for an ambiguous subject');
    assert.match(html, /No decision can be recorded here/);
    assert.match(html, /may belong to another item carrying this id/);
  });

  // Drawing is not writing. The page reads both stores and posts nothing, so
  // the store this card leaves alone is left alone by the code as well as by
  // the prose.
  it('drawing all of this writes nothing to the decision store', async () => {
    const items = ambiguousTrio();
    const { state } = await runAsync(inView(`${INBOX} return JSON.stringify(inbox());`), {
      items,
      decisions: trioDecisions(items),
    });
    assert.strictEqual(state.posts.length, 0, 'drawing the inbox recorded a decision');
    // NOT VACUOUS. The page did reach the decision store while drawing this —
    // otherwise "no write" would only be saying that nothing happened at all —
    // and every one of those calls was a read.
    assert.ok(state.calls.some((c) => c.url === '/api/decision'), 'the page never read the decision store at all');
    assert.strictEqual(
      state.calls.filter((c) => c.opts && c.opts.method).length,
      0,
      'the page sent a method other than a plain GET'
    );
  });
});

// ---------------------------------------------------------------------------
// the count can say "one" (T-0542, absorbing T-0540)
// ---------------------------------------------------------------------------

/**
 * THE CONVENTION THESE THREE DICTIONARIES ALREADY FOLLOW, and the reason there
 * is no plural machinery here to read: every counted string on this page is
 * phrased so that the number governs nothing. `нужно решение: {n}`,
 * `判断が必要：{n}件`, `устарело: {n}`, `сессий: {count}`, `{n} stale`,
 * `{n} unplaced` — not one of them agrees with its number, so each is right at
 * 1, at 2 and at 5 with no rule selecting a form. Following that convention is
 * what the brief asked for in place of starting a second one, and it is also
 * what the dictionaries can carry: every value in them is a flat string, held
 * that way by tests/ui-client.test.js, so a per-category plural entry has
 * nowhere to live.
 *
 * English was the one outlier. `{n} need a decision` carries a VERB that agrees,
 * which made "1 need a decision" the ordinary reading once D.15 made n = 1 the
 * ordinary state. It is now phrased like the other two and like the rest of this
 * page's counted strings; ru and ja needed no change at all, which is itself the
 * evidence that the convention was already there.
 *
 * BY DESIGN AND NOT BY ACCIDENT, which is what the shape case below holds true:
 * the drawn sentence is asserted to be the SAME at 1, at 2 and at 5 in every
 * language. A later "just add an -s branch" fix, in any of the three, breaks it
 * — and 5 is where a two-branch guess at Russian would show, because ru needs
 * three forms for any string whose noun its number does govern.
 */
describe('the needs-decision count reads correctly at one, at two and at five (T-0542, absorbing T-0540)', () => {
  const SAID = {
    en: (n) => `${n} awaiting a decision`,
    ru: (n) => `нужно решение: ${n}`,
    ja: (n) => `判断が必要：${n}件`,
  };

  async function navIn(lang, n) {
    const { result } = await runAsync(
      `(async function () {
        ${NAV}
        await new Promise(function (r) { setTimeout(r, 0); });
        setLang(${JSON.stringify(lang)});
        paintViewSwitch();
        return JSON.stringify({ nav: nav(), title: document.getElementById('open-items').title });
      })()`,
      { items: needsDecisionGroup(n) }
    );
    const out = JSON.parse(result);
    return { ...out.nav, title: out.title };
  }

  // One case per language per count. A loop that checked English alone and let
  // it stand for three would be exactly the two-branch guess this card was filed
  // for.
  for (const n of [1, 2, 5]) {
    for (const lang of ['en', 'ru', 'ja']) {
      it(`${lang} says it right for ${n}`, async () => {
        const out = await navIn(lang, n);
        assert.strictEqual(out.badge, String(n), `the badge does not read ${n}`);
        assert.ok(
          out.attentionName.includes(SAID[lang](n)),
          `${lang} at ${n} said "${out.attentionName}" instead of carrying "${SAID[lang](n)}"`
        );
        assert.ok(!/view_|attention_/.test(out.attentionName), `${lang} drew a key name: "${out.attentionName}"`);
      });
    }
  }

  it('the sentence does not change shape with the number, in any of the three', async () => {
    for (const lang of ['en', 'ru', 'ja']) {
      const shapes = new Set();
      for (const n of [1, 2, 5]) {
        const out = await navIn(lang, n);
        // The number taken back out. What is left is the sentence, and it has to
        // be the same sentence at every count.
        shapes.add(out.attentionName.split(String(n)).join('{n}'));
      }
      assert.strictEqual(
        shapes.size,
        1,
        `${lang} draws a different sentence at different counts: ${JSON.stringify([...shapes])}`
      );
    }
  });

  it('the title carries the same count the accessible name does, so neither can be fixed alone', async () => {
    for (const lang of ['en', 'ru', 'ja']) {
      const out = await navIn(lang, 1);
      assert.ok(out.title.includes(SAID[lang](1)), `${lang}: the title reads "${out.title}"`);
      assert.ok(out.attentionName.includes(SAID[lang](1)), `${lang}: the accessible name reads "${out.attentionName}"`);
    }
  });
});

describe('the task board keeps its own controls, and a round trip loses nothing (T-0514)', () => {
  // Exactly the set the track named, spelled out here rather than read from the
  // page, so a control quietly dropped from the group fails this file.
  const TASK_ONLY = ['new-task', 'type-filter', 'priority-filter', 'blocked-filter', 'search-filter', 'export-excel'];

  it('every task-only control carries `hidden` on ATTENTION and none of them does on TASKS', async () => {
    const { result } = await runAsync(
      `(async function () {
        var ids = ${JSON.stringify(TASK_ONLY)};
        function state() {
          var out = {};
          ids.forEach(function (id) { out[id] = document.getElementById(id).hidden === true; });
          out['label-filter'] = document.getElementById('label-filter').hidden === true;
          return out;
        }
        // The page's own load() is in flight when the script ends; let it land,
        // or what is measured is the header before the board first drew.
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        var start = state();
        showView('attention');
        await new Promise(function (r) { setTimeout(r, 0); });
        var onAttention = state();
        showView('board');
        return JSON.stringify({ start: start, onAttention: onAttention, back: state() });
      })()`,
      { items: [] }
    );
    const out = JSON.parse(result);
    for (const id of TASK_ONLY) {
      assert.strictEqual(out.start[id], false, `#${id} was already hidden on the task board`);
      assert.strictEqual(out.onAttention[id], true, `#${id} stayed in the accessibility tree over the inbox`);
      assert.strictEqual(out.back[id], false, `#${id} did not come back with the task board`);
    }
    // The label filter has a rule of its own — nothing to offer, nothing shown —
    // and the round trip must not turn it into a control that appears out of
    // nowhere over a board with no labels on it.
    assert.strictEqual(out.start['label-filter'], true, 'a board with no labels offered the label filter');
    assert.strictEqual(out.onAttention['label-filter'], true);
    assert.strictEqual(out.back['label-filter'], true, 'the round trip gave the board a label filter it never had');
  });

  it('the filter state is not touched by the switch, and the board is not redrawn by it', async () => {
    const { result } = await runAsync(
      `(async function () {
        // load() is in flight and answers with an empty board; it has to land
        // before these tasks are put in place, or it replaces them mid-test.
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        tasks = [
          { id: 'T-1', priority: 'Major', title: 'one', type: 'feature', status: 'ready', created: '2026-01-01', closed: '', briefs: [], labels: ['ui'] },
          { id: 'T-2', priority: 'Minor', title: 'two', type: 'bug', status: 'review', created: '2026-01-02', closed: '', briefs: [], labels: ['docs'] }
        ];
        typeFilter = 'bug';
        searchQuery = 'two';
        priorityFilter = new Set(['Minor', 'Major']);
        blockedOnly = true;
        labelFilter = new Set(['docs']);
        render();
        function filters() {
          return JSON.stringify({
            type: typeFilter,
            search: searchQuery,
            priorities: Array.from(priorityFilter).sort(),
            blocked: blockedOnly,
            labels: Array.from(labelFilter).sort()
          });
        }
        var before = filters();
        var boardBefore = scrollContainers.review.innerHTML;
        showView('attention');
        await new Promise(function (r) { setTimeout(r, 0); });
        showView('board');
        return JSON.stringify({
          before: before,
          after: filters(),
          boardSame: scrollContainers.review.innerHTML === boardBefore
        });
      })()`,
      { items: [] }
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.after, out.before, 'the switch changed the filter state');
    assert.deepStrictEqual(JSON.parse(out.before).priorities, ['Major', 'Minor']);
    assert.strictEqual(out.boardSame, true, 'the switch redrew the task board');
  });

  it('each surface keeps its own scroll offset', async () => {
    const { result } = await runAsync(
      `(async function () {
        var main = document.querySelector('main');
        main.scrollTop = 120;
        showView('attention');
        await new Promise(function (r) { setTimeout(r, 0); });
        var enteredAt = main.scrollTop;
        main.scrollTop = 460;
        showView('board');
        var backOnBoard = main.scrollTop;
        showView('attention');
        return JSON.stringify({ enteredAt: enteredAt, backOnBoard: backOnBoard, backOnAttention: main.scrollTop });
      })()`,
      { items: [] }
    );
    const out = JSON.parse(result);
    assert.strictEqual(out.enteredAt, 0, "the inbox opened at the board's scroll position");
    assert.strictEqual(out.backOnBoard, 120, 'the board came back scrolled to where the inbox was left');
    assert.strictEqual(out.backOnAttention, 460, 'the inbox came back scrolled to where the board was left');
  });

  it('ten round trips add no listener and no second switch', async () => {
    const { result } = await runAsync(
      `(async function () {
        function handlers(id) { return (document.getElementById(id)._listeners.click || []).length; }
        var before = { board: handlers('open-board'), attention: handlers('open-items') };
        for (var i = 0; i < 10; i++) { showView('attention'); showView('board'); }
        await new Promise(function (r) { setTimeout(r, 0); });
        return JSON.stringify({ before: before, after: { board: handlers('open-board'), attention: handlers('open-items') } });
      })()`,
      { items: [] }
    );
    const out = JSON.parse(result);
    assert.deepStrictEqual(out.before, { board: 1, attention: 1 });
    assert.deepStrictEqual(out.after, out.before, 'a switch left a listener behind');
  });

  it('TASKS is the landing view whatever the inbox holds, and no stored view is ever read', async () => {
    const { result } = await runAsync(
      `(async function () {
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        return JSON.stringify({ view: currentView, count: attentionNeedsDecisionCount() });
      })()`,
      { items: needsDecisionPopulation() }
    );
    const out = JSON.parse(result);
    assert.ok(out.count > 0, 'the inbox under test was empty, so landing on TASKS proves nothing');
    assert.strictEqual(out.view, 'board', 'a full inbox changed where the board opens');
    // D.2 is a decision, not a default: there is no remembered view to restore.
    const src = stripProse(UI_SRC);
    assert.ok(!/localStorage[^\n]*[Vv]iew/.test(src), 'the page reads or writes a stored view');
    assert.ok(!/setItem\([^)]*currentView/.test(src), 'the page remembers which view you were on');
  });
});

// ---------------------------------------------------------------------------
// 13. the nav says what it knows: three states, not two (T-0526 in T-0520)
// ---------------------------------------------------------------------------

/**
 * The nav after the page has loaded and one more frame has been let through, so
 * the read that feeds the count has landed either way it was going to land.
 */
function navAfterLoad() {
  return `(async function () {
    ${NAV}
    await new Promise(function (r) { setTimeout(r, 0); });
    await new Promise(function (r) { setTimeout(r, 0); });
    var out = nav();
    out.badgeUnknown = document.getElementById('attention-badge').classList.contains('unknown');
    out.error = attentionError;
    return JSON.stringify(out);
  })()`;
}

describe('the nav can say the board does not know, and never says it with a number (T-0526)', () => {
  it('a failed item read draws a mark that is neither the count nor nothing at all', async () => {
    // The three states, from three boards, compared against each other rather
    // than against three separate expectations: what this card is about is that
    // no two of them are drawn alike.
    const counted = JSON.parse((await runAsync(navAfterLoad(), { items: needsDecisionPopulation() })).result);
    const empty = JSON.parse((await runAsync(navAfterLoad(), { items: [] })).result);
    const failed = JSON.parse(
      (await runAsync(navAfterLoad(), { items: needsDecisionPopulation(), itemStatus: 403 })).result
    );

    assert.strictEqual(counted.badge, '3');
    assert.strictEqual(counted.badgeHidden, false);
    assert.strictEqual(empty.badge, '');
    assert.strictEqual(empty.badgeHidden, true);

    // The failed read is drawn, and drawn as itself.
    assert.ok(failed.error, 'a 403 on the item store left no error to draw');
    assert.strictEqual(failed.badgeHidden, false, 'a failed read drew the same nothing an empty inbox draws');
    assert.strictEqual(failed.badgeUnknown, true, 'the failed state carries no class of its own');
    assert.ok(failed.badge, 'the failed state drew an empty badge, which is the empty state again');
    assert.ok(!/[0-9]/.test(failed.badge), `the unknown state drew a number: "${failed.badge}"`);
    // And not by colour alone (D.13): the sentence is in the tab's own name.
    assert.match(failed.attentionName, /could not read the item store/);
    assert.doesNotMatch(failed.attentionName, /awaiting a decision/, 'it announced a count it does not have');
    assert.strictEqual(counted.badgeUnknown, false);
    assert.strictEqual(empty.badgeUnknown, false);
  });

  it('a stale count is not shown beside it: a failed read has no number to give', async () => {
    // The read succeeds, then fails. What the failure must not do is leave the
    // count from the last success standing as though it were still true.
    const box = await runAsync(navAfterLoad(), { items: needsDecisionPopulation() });
    assert.strictEqual(JSON.parse(box.result).badge, '3');
    box.state.itemStatus = 403;
    const after = JSON.parse(
      await runInSandbox(
        '',
        box.sandbox,
        `(async function () {
          onBoardEvent('changed');
          await new Promise(function (r) { setTimeout(r, 0); });
          await new Promise(function (r) { setTimeout(r, 0); });
          return JSON.stringify({
            badge: document.getElementById('attention-badge').textContent,
            unknown: document.getElementById('attention-badge').classList.contains('unknown'),
            name: document.getElementById('open-items').getAttribute('aria-label'),
            cached: externalItemsCache.length
          });
        })()`
      )
    );
    assert.strictEqual(after.unknown, true, 'the failed read went back to drawing a count');
    assert.ok(!/[0-9]/.test(after.badge), `the stale count survived the failure: "${after.badge}"`);
    assert.doesNotMatch(after.name, /3 awaiting a decision/, 'the accessible name still claims three items need a person');
    // Nothing was thrown away — the cache is what it was, and a later success
    // draws the count again.
    assert.strictEqual(after.cached, 6, 'the failure emptied the cache');
  });

  it('a dead server says it too: this is about the read, not about the status code', async () => {
    const out = JSON.parse(
      (await runAsync(navAfterLoad(), { items: needsDecisionPopulation(), throwOn: '/api/item' })).result
    );
    assert.strictEqual(out.badgeUnknown, true);
    assert.match(out.attentionName, /could not read the item store/);
  });

  it('a project with no doc/items.md draws NO mark and no count (gate U2)', async () => {
    // The criterion that keeps this from regressing U2, and it is not an
    // assumption: GET /api/item answers 200 with an empty list for a project
    // that has no item store at all, so nothing about that project can reach
    // the failure path. The fake wire answers exactly that.
    const box = await runAsync(navAfterLoad(), { items: [] });
    const out = JSON.parse(box.result);
    const answered = box.state.calls.filter((c) => c.url === '/api/item');
    assert.strictEqual(answered.length, 1, 'the empty store was read a different number of times');
    assert.strictEqual(out.error, '', 'an empty item store was reported as a failure');
    assert.strictEqual(out.badge, '', 'a project with no items drew something on the nav');
    assert.strictEqual(out.badgeHidden, true, 'the nothing state is out of sight but still announced');
    assert.strictEqual(out.badgeUnknown, false, 'an empty store was drawn as a store the board could not read');
    assert.strictEqual(out.attentionName, 'Attention', `the tab announced "${out.attentionName}"`);
  });

  it('the sentence is in all three dictionaries and none of them draws the key name', async () => {
    const dicts = dictionaries();
    for (const lang of ['en', 'ru', 'ja']) {
      assert.ok(dicts[lang].view_attention_unknown, `${lang} has no view_attention_unknown`);
    }
    assert.notStrictEqual(dicts.ru.view_attention_unknown, dicts.en.view_attention_unknown, 'ru was never translated');
    assert.notStrictEqual(dicts.ja.view_attention_unknown, dicts.en.view_attention_unknown, 'ja was never translated');
    const { result } = await runAsync(
      `(async function () {
        await new Promise(function (r) { setTimeout(r, 0); });
        await new Promise(function (r) { setTimeout(r, 0); });
        var out = {};
        ['en', 'ru', 'ja'].forEach(function (l) {
          setLang(l);
          out[l] = {
            name: document.getElementById('open-items').getAttribute('aria-label'),
            title: document.getElementById('open-items').title
          };
        });
        return JSON.stringify(out);
      })()`,
      { items: needsDecisionPopulation(), itemStatus: 403 }
    );
    const out = JSON.parse(result);
    for (const lang of ['en', 'ru', 'ja']) {
      assert.ok(out[lang].name.includes(dicts[lang].view_attention_unknown), `${lang} did not draw the sentence`);
      assert.ok(out[lang].title.includes(dicts[lang].view_attention_unknown), `${lang} left it out of the title`);
      assert.ok(!out[lang].name.includes('view_attention_unknown'), `${lang} drew the key name`);
    }
  });
});

// ---------------------------------------------------------------------------
// 14. the card's trust chip has a name a screen reader can read (T-0520)
// ---------------------------------------------------------------------------

describe('the trust chip says its class, its count and what the class means (T-0520)', () => {
  function chipsOf(item) {
    const html = run(`attentionCardHtml(${JSON.stringify(item)}, 0, [])`).result;
    return html.match(/<span class="attention-trust-chip[^]*?<\/span><\/span>/g) || [];
  }

  it('every chip carries an accessible name, and it is not the two runs of text glued together', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const chips = chipsOf(item);
    assert.strictEqual(chips.length, 3, 'the market fixture no longer draws three classes');
    for (const chip of chips) {
      const label = /aria-label="([^"]*)"/.exec(chip);
      assert.ok(label, `a chip carries no accessible name: ${chip}`);
      // What the name has to beat: the contents, which read as `Observed3`.
      const contents = chip.replace(/<[^>]*>/g, '');
      assert.notStrictEqual(label[1], contents, 'the name is the glued-together contents again');
      assert.match(label[1], /[0-9]/, 'the name drops the count');
    }
  });

  it('the name carries the class hint, so what the class MEANS is not pointer-only', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const dicts = dictionaries();
    const hints = ['trust_reported_hint', 'trust_observed_hint', 'trust_ai_hint'].map((k) => dicts.en[k]);
    const names = chipsOf(item).map((c) => /aria-label="([^"]*)"/.exec(c)[1]);
    for (const hint of hints) {
      // The attribute is escaped, so the comparison is against the escaped form.
      const escaped = hint.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      assert.ok(
        names.some((n) => n.includes(escaped)),
        `no chip announces "${hint}" — the hint is back to being title-only`
      );
    }
    // And the hint stayed on `title` as well: a pointer loses nothing.
    for (const chip of chipsOf(item)) assert.match(chip, /title="[^"]+"/);
  });

  it('it does not put the provenance section on every chip', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const dicts = dictionaries();
    for (const chip of chipsOf(item)) {
      for (const key of ['attention_trust_derived', 'attention_trust_rule_ai', 'attention_trust_rule_reported']) {
        assert.ok(!chip.includes(dicts.en[key]), `the chip carries ${key}, which belongs to Provenance / trust`);
      }
    }
  });

  it('the name is translated in all three languages and no dictionary draws the key', () => {
    const item = wireItems([buildFullEnvelopeItem()])[0];
    const dicts = dictionaries();
    for (const lang of ['en', 'ru', 'ja']) {
      assert.ok(dicts[lang].attention_trust_chip_aria, `${lang} has no attention_trust_chip_aria`);
      const html = run(
        `(function () { setLang(${JSON.stringify(lang)}); return attentionCardHtml(${JSON.stringify(item)}, 0, []); })()`
      ).result;
      assert.ok(!html.includes('attention_trust_chip_aria'), `${lang} drew the key name`);
      assert.ok(html.includes(dicts[lang].trust_observed), `${lang} did not draw the class word`);
      assert.ok(html.includes(dicts[lang].trust_observed_hint), `${lang} did not draw the class hint in the name`);
    }
    assert.notStrictEqual(dicts.ru.attention_trust_chip_aria, dicts.en.attention_trust_chip_aria, 'ru untranslated');
    assert.notStrictEqual(dicts.ja.attention_trust_chip_aria, dicts.en.attention_trust_chip_aria, 'ja untranslated');
  });
});

// ---------------------------------------------------------------------------
// 15. the DETAIL's evidence chips say the same thing, one screen in (T-0531)
// ---------------------------------------------------------------------------

describe("each evidence entry says what its class means, and not only to a pointer (T-0531)", () => {
  function detailOf(item, lang) {
    const code = lang
      ? `(function () { setLang(${JSON.stringify(lang)}); return attentionDetailHtml(${JSON.stringify(item)}, []); })()`
      : `attentionDetailHtml(${JSON.stringify(item)}, [])`;
    return run(code).result;
  }

  /** The evidence list's own markup, opening tag to closing tag. */
  function evidenceListOf(html) {
    const at = html.indexOf('<ul class="item-evidence-list">');
    assert.notStrictEqual(at, -1, 'the detail draws no evidence list at all');
    return html.slice(at, html.indexOf('</ul>', at) + 5);
  }

  function entriesOf(html) {
    const list = evidenceListOf(html);
    const entries = list.match(/<li class="item-evidence-entry">[\s\S]*?<\/li>/g) || [];
    assert.ok(entries.length, 'the evidence list holds no entries');
    return entries;
  }

  /** Every class the item's own evidence carries, as the hints they map to. */
  function hintsOf(item, dict) {
    const byClass = {
      REPORTED: 'trust_reported_hint', OBSERVED: 'trust_observed_hint',
      AI_INFERRED: 'trust_ai_hint', UNKNOWN: 'trust_unknown_hint',
    };
    return item.evidence.map((e) => dict[byClass[e.class] || 'trust_unknown_hint']);
  }

  it('every entry carries its own class hint as text, not only in an attribute', () => {
    // The defect: `<span class="trust-flag ..." title="HINT">Observed</span>`,
    // where stripping the tags leaves the bare word and nothing that says what
    // the word means. Both fixtures, because between them they carry all four
    // classes and the sparse one repeats a class across entries.
    const dicts = dictionaries();
    for (const build of [buildFullEnvelopeItem, buildSparseEnvelopeItem]) {
      const item = wireItems([build()])[0];
      const entries = entriesOf(detailOf(item));
      assert.strictEqual(entries.length, item.evidence.length);
      const hints = hintsOf(item, dicts.en);
      entries.forEach((entry, i) => {
        const text = entry.replace(/<[^>]*>/g, '');
        assert.ok(
          text.includes(hints[i]),
          `entry ${i} of ${item.producer} draws no meaning for its class — the text was ${JSON.stringify(text)}`
        );
      });
    }
  });

  it('the four classes are each explained, and never explained as one another', () => {
    const dicts = dictionaries();
    const seen = new Set();
    for (const build of [buildFullEnvelopeItem, buildSparseEnvelopeItem]) {
      const item = wireItems([build()])[0];
      const entries = entriesOf(detailOf(item));
      entries.forEach((entry, i) => {
        const cls = item.evidence[i].class;
        seen.add(cls);
        const text = entry.replace(/<[^>]*>/g, '');
        const mine = hintsOf(item, dicts.en)[i];
        // Non-vacuous: with nothing explained at all, "explained as another
        // class" would be trivially true for every entry.
        assert.ok(text.includes(mine), `a ${cls} entry explains nothing, so it explains nothing wrongly either`);
        for (const key of ['trust_reported_hint', 'trust_observed_hint', 'trust_ai_hint', 'trust_unknown_hint']) {
          const hint = dicts.en[key];
          if (hint === mine) continue;
          assert.ok(!text.includes(hint), `a ${cls} entry is explained with ${key}`);
        }
      });
    }
    assert.deepStrictEqual(
      [...seen].sort(),
      ['AI_INFERRED', 'OBSERVED', 'REPORTED', 'UNKNOWN'],
      'the two fixtures stopped covering all four classes'
    );
  });

  it('the class WORD is still drawn, so colour is still not the sole signal (D.13)', () => {
    const dicts = dictionaries();
    const item = wireItems([buildFullEnvelopeItem()])[0];
    for (const entry of entriesOf(detailOf(item))) {
      const chip = /<span class="trust-flag [\w-]+"[^>]*>([^<]*)<\/span>/.exec(entry);
      assert.ok(chip, `the entry lost its chip: ${entry}`);
      assert.ok(chip[1].trim(), 'the chip is drawn empty — the word is gone and only the hue is left');
    }
    for (const word of [dicts.en.trust_reported, dicts.en.trust_observed, dicts.en.trust_ai]) {
      assert.ok(evidenceListOf(detailOf(item)).includes(`>${word}<`), `the visible word "${word}" is gone`);
    }
    // And `title` is still there: taking it away would help no pointer.
    for (const entry of entriesOf(detailOf(item))) assert.match(entry, /class="trust-flag [\w-]+" title="[^"]+"/);
  });

  it('the meaning is drawn out of sight rather than hidden from the reader who needs it', () => {
    // The whole point of the fix. `display:none`, `visibility:hidden` and a
    // zero-width box all take the text out of the accessibility tree as well,
    // which would put the meaning back out of reach while looking identical on
    // screen. tests/attention-browser.test.js is what holds the CSS to that;
    // here we only hold that the text lives in a node marked for the treatment.
    const item = wireItems([buildFullEnvelopeItem()])[0];
    for (const entry of entriesOf(detailOf(item))) {
      assert.match(entry, /<span class="visually-hidden">[^<]+<\/span>/, `entry draws no off-screen text: ${entry}`);
      assert.ok(!/aria-hidden/.test(entry), 'the entry hides something from the reader it was written for');
    }
  });

  it('it adds no focus stop to the fold the keyboard has to pass through', () => {
    // T-0520 repaired a keyboard trap in this dialog by putting `summary` into
    // FOCUSABLE_SEL. Five entries times a focusable chip each would undo that
    // gain from the other side, by making Evidence expensive to tab past on the
    // way to the decision controls. The sparse fixture is the five-entry one.
    const item = wireItems([buildSparseEnvelopeItem()])[0];
    assert.strictEqual(item.evidence.length, 5, 'the five-entry fixture stopped having five entries');
    const list = evidenceListOf(detailOf(item));
    assert.ok(!/\btabindex\b/.test(list), 'an evidence entry was given a tab stop');
    assert.ok(
      !/<(a|button|input|select|textarea|summary)\b/.test(list),
      'the evidence list grew a focusable element per entry'
    );
  });

  it('it does not restate the provenance section on every entry', () => {
    const dicts = dictionaries();
    const item = wireItems([buildSparseEnvelopeItem()])[0];
    for (const entry of entriesOf(detailOf(item))) {
      for (const key of [
        'attention_trust_derived', 'attention_trust_rule_ai',
        'attention_trust_rule_reported', 'attention_trust_rule_confidence',
      ]) {
        assert.ok(!entry.includes(dicts.en[key]), `${key} was copied onto an evidence entry`);
      }
    }
  });

  it('the meaning is drawn in all three languages, and no dictionary draws the key name', () => {
    const dicts = dictionaries();
    const item = wireItems([buildFullEnvelopeItem()])[0];
    for (const lang of ['en', 'ru', 'ja']) {
      assert.ok(dicts[lang].item_evidence_class_meaning, `${lang} has no item_evidence_class_meaning`);
      const list = evidenceListOf(detailOf(item, lang));
      assert.ok(!list.includes('item_evidence_class_meaning'), `${lang} drew the key name`);
      assert.ok(!list.includes('{hint}'), `${lang} left the placeholder unfilled`);
      // TEXT, not the whole markup: every one of these hints is in `title=` as
      // well, and a check that read the markup would pass against the defect
      // this card exists for.
      const text = list.replace(/<[^>]*>/g, '');
      for (const key of ['trust_reported_hint', 'trust_observed_hint', 'trust_ai_hint']) {
        assert.ok(text.includes(dicts[lang][key]), `${lang} did not draw ${key} as text in the evidence list`);
      }
    }
  });
});

// T-0130, for the checks T-0518 added. Each was made to fail against the defect
// it guards, by breaking the code by hand and running this file. None of those
// breakages is part of any commit.
//
//   the envelope once       making residualContextKeys() (server/items.js)
//                           return every key — the behaviour before this card —
//                           failed "no envelope value is rendered in two
//                           places, asserted per key", "and the once is not
//                           zero", and "the context block draws the residual
//                           keys the SERVER named". Reinstating the old detail
//                           layout, with the whole `context` drawn in front of
//                           the decision, failed the same three.
//   no client copy          planting the ten envelope key names back in
//                           attentionContextSectionHtml() failed "the client
//                           holds no copy of the envelope key list" AND "an
//                           item that declared no envelope has its context
//                           drawn whole" — the silent half of that mistake.
//   the folds               adding `open` to attentionFoldHtml() failed "every
//                           secondary section is a <details> with no `open`".
//   the decided state       removing the .attention-decision-current box failed
//                           "the recorded decision states all four facts".
//
// And the coupling the card is measured on, demonstrated rather than asserted:
// adding `tolerance_mm` to ATTENTION_CONTEXT_KEYS, with ui/index.html not
// touched, changed the drawn context rows from
// `occupied_at,markers,tolerance_mm` to `occupied_at,markers`. The key was put
// back; only the two tests that name that key literally went red while it was
// there.

// T-0130 again, for the checks T-0519 added. Nine breakages were applied to
// ui/index.html by hand, each run against this file and then reverted; none is
// part of any commit. Every one of the fourteen new checks is red under at
// least one of them.
//
//   1 the cue flattened back to one `N evidence` count — the defect this card
//     exists for — turned TEN red, among them "two items with equally many
//     entries but different classes do not draw the same cue", both UNKNOWN
//     checks, and "the chip follows the class the SERVER derived".
//   2 the chip keeping its colour and losing its word (D.13) turned six red,
//     including "the classes are told apart by their WORDS". The real-browser
//     check in tests/attention-browser.test.js went red on the same breakage:
//     "expected four distinct class words across the two cards, saw: 1, 2".
//   3 trustClassKey() failing OPEN to OBSERVED instead of UNKNOWN turned "a
//     class string the page has never heard of counts as UNKNOWN" red.
//   4 the confidence moved inside the trust cue container (D.12) turned "the
//     producer's confidence is verbatim, and is not part of the trust cue" red.
//   5 uncertainty and limitations summed into one count turned "uncertainty
//     and limitations stay two counts" red — and, because the second key then
//     had no reader, the dictionaries' own dead-key check as well.
//   6 Provenance / trust refilled with the evidence list — the exact defect the
//     section is forbidden to be — turned "it says the same thing for a
//     three-entry item and a five-entry one" and "no entry of the evidence list
//     is restated inside it" red.
//   7 that section drawn without its has-evidence guard turned "an item with no
//     evidence draws no such section" red.
//   8 an evidence-type-to-class table planted in the page turned "ui/index.html
//     names no evidence TYPE at all" red.
//   9 one new string left out of the ru dictionary turned "every string it adds
//     is in all three dictionaries" red, along with both parity checks.

// T-0130 for the checks T-0520 added. Six breakages, applied to ui/index.html by
// hand, run against this file and reverted; none is part of any commit.
//
//   1 `unknown = false` in paintViewSwitch() — the state before this card —
//     turned four red, among them "a failed item read draws a mark that is
//     neither the count nor nothing at all" and "a dead server says it too".
//   2 `unknown = true` turned seven red, the U2 guard "a project with no
//     doc/items.md draws NO mark and no count" among them. Both directions are
//     broken on purpose: a marker that never fires and one that always fires
//     lose this in two different ways, and only one of them is visible to a
//     person who has items in the store.
//   3 the mark replaced by the count the last successful read left behind
//     turned "a stale count is not shown beside it" red.
//   4 view_attention_unknown dropped from the ru dictionary turned the sentence
//     check red, and the dictionaries' own parity check with it.
//   5 the chip's aria-label removed turned "every chip carries an accessible
//     name" and "the name carries the class hint" red — and, because the key
//     then had no reader, the dead-key check as well.
//   6 the provenance paragraph appended to that name turned "it does not put
//     the provenance section on every chip" red.

// T-0130 for the checks T-0531 added. Eight breakages, applied to ui/index.html
// by hand, each run against this file and reverted; none is part of any commit.
// Every one of the seven new checks is red under at least one of them.
//
//   1 the off-screen span removed, leaving the hint in `title=` and nowhere
//     else — the exact state before this card — turned four red, among them
//     "every entry carries its own class hint as text, not only in an
//     attribute", and the dictionaries' dead-key check with them.
//   2 `.visually-hidden` changed to `display: none` — the meaning off the
//     screen AND out of the accessibility tree, which is the defect wearing
//     the fix's markup — left ALL SEVEN of these green. It is caught only in
//     tests/attention-browser.test.js, and it is why that check exists.
//   3 the same with `visibility: hidden`: all seven green here, red there.
//   4 the same rule left in flow (clip alone, no absolute positioning): all
//     seven green here; the browser file measured the hint taking 379x18 px in
//     the middle of the row.
//   5 the ja entry dropped turned "the meaning is drawn in all three languages"
//     red, and both dictionary parity checks with it.
//   6 the class hint swapped for the provenance paragraph — one entry of the
//     two forbidden shapes — turned four red, "it does not restate the
//     provenance section on every entry" among them.
//   7 `tabindex="0"` put on the chip turned "it adds no focus stop to the fold
//     the keyboard has to pass through" red, and the browser file reported "the
//     evidence list grew 3 tab stops for 3 entries".
//   8 the class word dropped, leaving the hue alone (D.13), turned "the class
//     WORD is still drawn" red.
