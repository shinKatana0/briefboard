'use strict';

// T-0510, the genuine-browser half of the attention view.
//
// WHY THIS FILE EXISTS AT ALL. Every other test of this view runs on the fake
// DOM in tests/helpers/ui-harness.js, which has no styles and therefore cannot
// answer the one question the switch turns on: is the hidden region actually
// gone? It was not. `.board { display: grid }` beats the UA stylesheet's
// `[hidden] { display: none }`, so the task board stayed on screen underneath
// the inbox that had replaced it — found by looking at a capture, on 2026-09-06,
// after every fake-DOM assertion about `hidden` had passed. A rule now says
// `[hidden] { display: none !important; }` and this file is what keeps it true.
//
// It reuses tools/screenshot.mjs wholesale, exactly as tests/item-browser.test.js
// does: findBrowser() to locate a real Chrome or Edge, run() to drive one
// against a real board. The check is synchronous computed-style inspection
// inside the page, and a snippet that throws is reported by run() as a failed
// capture — which this turns into a failing test.
//
// SKIPPED, WITH A REASON, WHERE NO BROWSER IS FOUND — never silently, and never
// reported as though it had run.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { REALLY_VISIBLE } = require('./helpers/visibility.js');
const { acceptItem, SCHEMA_VERSION } = require('../server/items.js');
const { appendDecision, itemSubjectId } = require('../server/decisions.js');
const { buildFullEnvelopeItem } = require('./fixtures/attention-fixture-market.js');
const { buildSparseEnvelopeItem } = require('./fixtures/attention-fixture-project.js');

const SCREENSHOT_CLI = path.join(__dirname, '..', 'tools', 'screenshot.mjs');

const activeRoots = [];

function makeRoot() {
  const root = tempDir('briefboard-attention-browser-');
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'doc', 'backlog.md'),
    '# Backlog\n\n## T-0001 · Major · a task on the other view\n\n- type: feature\n- status: ready\n\n'
  );
  return root;
}

/**
 * A board with enough tasks to fill the viewport and enough variety to switch
 * every filter on: two types, four priorities, labels, and a word only some of
 * the titles carry. What the round-trip proof needs is a board whose drawing
 * would visibly change if any one filter were reset (T-0514).
 */
function makeBusyRoot(count = 30) {
  const root = tempDir('briefboard-attention-busy-');
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  const priorities = ['Blocker', 'Critical', 'Major', 'Medium', 'Minor'];
  const statuses = ['backlog', 'open', 'ready', 'in_progress', 'review'];
  let out = '# Backlog\n\n';
  for (let i = 1; i <= count; i++) {
    const id = `T-${String(i).padStart(4, '0')}`;
    const type = i % 3 === 0 ? 'bug' : 'feature';
    const word = i % 2 === 0 ? 'hydrology' : 'masonry';
    out +=
      `## ${id} · ${priorities[i % priorities.length]} · ${word} work item ${i}\n\n` +
      `- type: ${type}\n- status: ${statuses[i % statuses.length]}\n- labels: ${i % 2 ? 'ui' : 'docs'}\n\n` +
      `something to read on card ${i}\n\n`;
  }
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), out);
  return root;
}

// A string with NO break opportunity in it anywhere. Constructed, and not hoped
// for in a fixture: what an unbreakable identifier does to a layout is the whole
// question, and neither fixture happens to carry one long enough to answer it.
const UNBREAKABLE = 'z'.repeat(260);

/**
 * The project the width and keyboard checks run against: both fixtures — the
 * market-like one, whose `markers` is real nested content, and the sparse one —
 * plus one item built entirely out of identifiers that cannot wrap, in every
 * field a producer controls. The three of them are indexes 0, 1 and 2.
 */
function responsiveRoot() {
  const root = makeRoot();
  const backlog = path.join(root, 'doc', 'backlog.md');
  acceptItem(backlog, buildFullEnvelopeItem());
  acceptItem(backlog, buildSparseEnvelopeItem());
  acceptItem(backlog, {
    schema_version: SCHEMA_VERSION,
    producer: `producer-${UNBREAKABLE}`,
    item_id: `id-${UNBREAKABLE}`,
    statement: `statement-${UNBREAKABLE}`,
    context: {
      kind: 'attention-item',
      category: 'needs-decision',
      why: `why-${UNBREAKABLE}`,
      recommendation: `recommendation-${UNBREAKABLE}`,
      confidence: `confidence-${UNBREAKABLE}`,
      [`key-${UNBREAKABLE}`]: `value-${UNBREAKABLE}`,
    },
    evidence: [{ type: 'report', ref: `ref-${UNBREAKABLE}` }],
  });
  // One quiet item, so the folded group exists for the keyboard checks.
  acceptItem(backlog, {
    schema_version: SCHEMA_VERSION,
    producer: 'a-relay',
    item_id: 'quiet-1',
    statement: 'something was filed and nothing about it needs a person',
    context: { kind: 'attention-item', category: 'informational' },
  });
  return root;
}

/** Runs one snippet against a real board and fails the test if it throws. */
async function drive(shot, browser, root, snippet, name, size) {
  const outDir = tempDir('briefboard-attention-browser-out-');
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

afterEach(() => {
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

// Synchronous, for the reason tests/item-browser.test.js gives: only a
// synchronous throw is seen by the runner. The two stores are read with
// blocking XHRs and handed to the page's own functions, which is what
// loadAttention() does with the same two answers.
const CHECK_SNIPPET = `(function(){
  function g(u){
    var x = new XMLHttpRequest();
    x.open('GET', u, false);
    x.send(null);
    if (x.status !== 200) throw new Error('attention-browser: GET ' + u + ' answered ' + x.status);
    return JSON.parse(x.responseText);
  }
  function shown(id){ return getComputedStyle(document.getElementById(id)).display; }
  if (shown('board') === 'none') throw new Error('attention-browser: the board was not displayed to begin with');
  externalItemsCache = g('/api/item').items;
  decisionsCache = g('/api/decision').decisions;
  showView('attention');
  renderAttention();
  if (shown('board') !== 'none') {
    throw new Error('attention-browser: FAILED - the task board is still displayed under the attention view (display: ' + shown('board') + ')');
  }
  if (shown('strip-done') !== 'none' || shown('strip-cancelled') !== 'none') {
    throw new Error('attention-browser: FAILED - a done/cancelled strip is still displayed under the attention view');
  }
  var region = document.getElementById('attention');
  if (getComputedStyle(region).display === 'none') throw new Error('attention-browser: the attention view drew nothing');
  var headings = [].slice.call(region.querySelectorAll('[data-attention-group]')).map(function (el) { return el.getAttribute('data-attention-group'); });
  if (headings.join(',') !== 'NEEDS_DECISION,WORTH_REVIEWING,INFORMATIONAL,UNCATEGORISED') {
    throw new Error('attention-browser: the four groups were not drawn in order, saw ' + headings.join(','));
  }
  if (region.querySelectorAll('[data-attention-index]').length !== 2) {
    throw new Error('attention-browser: expected the two seeded items as cards');
  }
  if (document.getElementById('open-items').getAttribute('aria-pressed') !== 'true') {
    throw new Error('attention-browser: the switch does not announce the view it is on');
  }
  showView('board');
  if (shown('board') === 'none') throw new Error('attention-browser: FAILED - the board did not come back');
  if (getComputedStyle(document.getElementById('attention')).display !== 'none') {
    throw new Error('attention-browser: FAILED - the attention view is still displayed over the board');
  }
  showView('attention');
})()`;

// T-0514, the control-leakage half. Same method and the same reason: a
// fake-DOM assertion that `hidden` was SET is the exact check that passed while
// the board was still on screen underneath the inbox, so what a task control
// costs a person on the attention surface — being focusable, being announced,
// being clickable over a board they cannot see — is only answerable by asking a
// real engine what it computed.
//
// It also carries the round trip: every filter set, the switch made both ways,
// and the board compared against the drawing it had before it left.
const ROUND_TRIP_SNIPPET = `(function(){
  function el(id){ var e = document.getElementById(id); if(!e) throw new Error('T-0514: no #' + id + ' in the header'); return e; }
  function display(id){ return getComputedStyle(el(id)).display; }
  function must(cond, msg){ if(!cond) throw new Error('T-0514: FAILED - ' + msg); }
  // The task board's own controls, and the chrome that belongs to both surfaces.
  var TASK_ONLY = ['new-task','type-filter','priority-filter','blocked-filter','label-filter','search-filter','export-excel'];
  var BOTH = ['view-switch','open-board','open-items','lang-toggle','theme-toggle','exit-board','live','project-name'];
  var main = document.querySelector('main');

  TASK_ONLY.forEach(function(id){ must(display(id) !== 'none', 'the task board opened without #' + id); });

  // Every filter, set through the controls a person actually uses.
  document.querySelector('[data-type="bug"]').click();
  document.querySelector('[data-priority="Major"]').click();
  el('blocked-filter').click();
  var search = el('search-filter');
  search.value = 'hydrology';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  el('label-filter-btn').click();
  var pick = document.querySelector('[data-label-pick="docs"]');
  must(pick, 'the label filter offered no "docs" to pick');
  pick.checked = true;
  pick.dispatchEvent(new Event('change', { bubbles: true }));

  var before = {
    board: el('board').innerHTML,
    type: typeFilter,
    search: searchQuery,
    priorities: Array.from(priorityFilter).sort().join(','),
    blocked: blockedOnly,
    labels: Array.from(labelFilter).sort().join(',')
  };
  must(before.type === 'bug' && before.blocked === true && before.search === 'hydrology', 'the filters did not take');
  must(before.priorities === 'Major' && before.labels === 'docs', 'the priority or label selection did not take');
  var drawnCards = el('board').querySelectorAll('.card').length;
  must(drawnCards > 0, 'the filtered board drew nothing, so an identical drawing afterwards would prove nothing');

  showView('attention');
  TASK_ONLY.forEach(function(id){
    must(display(id) === 'none', '#' + id + ' is still displayed over the attention view (display: ' + display(id) + ')');
    must(el(id).hidden === true, '#' + id + ' is out of sight but still in the accessibility tree');
    // Computed display is asked of the element itself, and on a DESCENDANT of a
    // display:none element it still reports that descendant's own value — the
    // trap that let the board stay visible under the inbox in T-0510. These two
    // are the checks that cannot be fooled that way: a box that is laid out
    // nowhere, and the hidden attribute found by walking up from the element.
    must(el(id).getClientRects().length === 0, '#' + id + ' still occupies a box on the attention view');
    var walk = el(id), hiddenSomewhere = false;
    while (walk) { if (walk.hidden === true) { hiddenSomewhere = true; break; } walk = walk.parentElement; }
    must(hiddenSomewhere, '#' + id + ' is hidden by nothing an ancestor walk can find');
  });
  BOTH.forEach(function(id){ must(display(id) !== 'none', 'board chrome #' + id + ' disappeared with the task controls'); });

  // The inbox arrives on a fetch and this snippet is synchronous, so what is on
  // screen at this instant is the loading line — which has nothing to scroll.
  // The two stores are read with blocking XHRs and handed to the page's own
  // renderer, exactly as tests/attention-browser.test.js's other snippet does,
  // so the offset below is measured against the drawn inbox.
  function get(u){ var x = new XMLHttpRequest(); x.open('GET', u, false); x.send(null); return JSON.parse(x.responseText); }
  externalItemsCache = get('/api/item').items;
  decisionsCache = get('/api/decision').decisions;
  renderAttention();

  // The scroll offset of THIS surface, remembered while the other is shown.
  must(main, 'there is no <main> to scroll');
  must(main.scrollHeight > main.clientHeight + 40,
    'the seeded inbox did not outgrow the viewport, so the scroll criterion was never measured');
  main.scrollTop = 80;
  var scrolled = main.scrollTop;
  must(scrolled > 0, 'the inbox would not scroll, so the offset could not be set');

  showView('board');
  TASK_ONLY.forEach(function(id){
    must(display(id) !== 'none', '#' + id + ' did not come back with the task board');
    must(el(id).hidden === false, '#' + id + ' came back on screen but still carries hidden');
  });
  must(display('board') !== 'none', 'the board did not come back');
  must(el('board').innerHTML === before.board, 'the board was drawn differently after the round trip');
  must(typeFilter === before.type, 'the type filter was lost: ' + typeFilter);
  must(searchQuery === before.search, 'the search text was lost: ' + searchQuery);
  must(Array.from(priorityFilter).sort().join(',') === before.priorities, 'the priority selection was lost');
  must(blockedOnly === before.blocked, 'the blocked toggle was lost');
  must(Array.from(labelFilter).sort().join(',') === before.labels, 'the label selection was lost');
  must(el('search-filter').value === before.search, 'the search box came back empty');

  must(main.scrollTop === 0, 'the task board came back scrolled to where the inbox was left (' + main.scrollTop + ')');
  showView('attention');
  must(main.scrollTop === scrolled, 'the inbox came back scrolled to ' + main.scrollTop + ' instead of ' + scrolled);
  showView('board');

  // Ten more round trips: nothing accumulates, and the drawing is still the one
  // the board left behind.
  for (var i = 0; i < 10; i++) { showView('attention'); showView('board'); }
  must(el('board').innerHTML === before.board, 'ten round trips changed the board');
  var tabs = Array.from(document.querySelectorAll('#view-switch button'), function(button) { return button.id; });
  must(tabs.join(',') === 'open-board,open-items,open-storage,open-insights', 'the switch controls changed: ' + tabs.join(','));

  // The count on the nav: one seeded item is in NEEDS_DECISION.
  var badge = el('attention-badge');
  must(display('attention-badge') !== 'none', 'the needs-decision count is not shown while one item needs a decision');
  must(badge.textContent === '1', 'the count reads "' + badge.textContent + '" for one needs-decision item');
  must(el('open-board').getAttribute('aria-pressed') === 'true', 'the switch does not say TASKS is the current surface');
  must(el('open-items').getAttribute('aria-pressed') === 'false', 'both tabs claim to be current');
  // Colour is not the only signal (track decision D.13).
  must(el('view-board-mark').textContent !== '', 'the current surface carries no marker of its own');
  must(el('view-attention-mark').textContent === '', 'the surface you are not on is marked as current');
})()`;

// S1 of the track: a populated task board and no doc/items.md at all. Nothing
// new is shown, nothing fails, and the region the inbox would use is never even
// drawn into.
const KANBAN_ONLY_SNIPPET = `(function(){
  function must(cond, msg){ if(!cond) throw new Error('T-0514: FAILED - ' + msg); }
  var x = new XMLHttpRequest();
  x.open('GET', '/api/item', false);
  x.send(null);
  must(x.status === 200, 'a project with no doc/items.md answered ' + x.status + ' for /api/item');
  must(JSON.parse(x.responseText).items.length === 0, 'the empty store answered with items');
  must(getComputedStyle(document.getElementById('board')).display !== 'none', 'the task board did not draw');
  must(document.getElementById('board').querySelectorAll('.card').length > 0, 'the task board drew no cards');
  must(getComputedStyle(document.getElementById('attention-badge')).display === 'none', 'an empty inbox still put a count on the nav');
  must(document.getElementById('attention-badge').hidden === true, 'the empty count is out of sight but still announced');
  must(document.getElementById('attention-badge').textContent === '', 'the count drew a zero instead of nothing');
  must(document.getElementById('attention').innerHTML === '', 'the inbox drew itself into a hidden region nobody asked for');
  must(attentionError === '', 'a project with no items reported an error: ' + attentionError);
  must(externalItemsCache.length === 0, 'the empty store filled the cache');
  must(currentView === 'board', 'the board did not open on TASKS');
  // The one visible change: the surfaces are named, and the count is absent.
  must(document.getElementById('view-board-label').textContent !== '', 'the TASKS tab is unlabelled');
  must(document.getElementById('view-attention-label').textContent !== '', 'the ATTENTION tab is unlabelled');
  // The runner reports a snippet that changes nothing as a failure, and every
  // check above is a read. A round trip is the mutation, and it leaves the
  // picture on the surface this scenario is about — an empty inbox is reachable
  // and says so, without a task control following it there.
  document.getElementById('open-items').click();
  must(document.getElementById('attention').innerHTML !== '', 'an empty inbox drew nothing at all when it was opened');
  must(getComputedStyle(document.getElementById('new-task')).display === 'none', 'a task control followed the person into an empty inbox');
  document.getElementById('open-board').click();
})()`;

// T-0517, the density half. The fake DOM has no styles and no <details>
// semantics, so it can say the markup carries a fold and cannot say whether the
// fold does anything: whether the twenty notices really stop taking the screen,
// whether the one decision really occupies it, and whether a click really
// brings the notices back. That is the same gap that let the task board stay on
// screen under the inbox in T-0510, and it is answered the same way — by asking
// a real engine what it laid out.
const DENSITY_SNIPPET = `(function(){
  function must(cond, msg){ if(!cond) throw new Error('T-0517: FAILED - ' + msg); }
  function g(u){
    var x = new XMLHttpRequest();
    x.open('GET', u, false);
    x.send(null);
    if (x.status !== 200) throw new Error('T-0517: GET ' + u + ' answered ' + x.status);
    return JSON.parse(x.responseText);
  }
  function section(group){
    var el = document.querySelector('[data-attention-group="' + group + '"]');
    must(el, 'no ' + group + ' section was drawn');
    return el;
  }
  // WHY NOT getClientRects(). It is the instrument the control-leakage checks
  // above use, and it is the WRONG one here — measured on Chrome, 2026-09-07:
  // a closed <details> is 20px tall and its card still reports one client rect
  // 105px high, because the content sits in a ::details-content subtree whose
  // layout is SKIPPED by content-visibility:hidden rather than removed by
  // display:none, and the geometry APIs answer out of that skipped layout.
  // checkVisibility() is the API that knows the difference, and the element's
  // own laid-out height is the fact a person actually sees.
  //
  // Which FORM of it, per assertion, is the second question, and the default
  // answers only half of it: reallyVisible() below is the one that also sees
  // \`visibility: hidden\` and \`opacity: 0\` (tests/helpers/visibility.js, T-0538).
  ${REALLY_VISIBLE}
  function insideClosedFold(el){
    var walk = el;
    while (walk) {
      if (walk.tagName === 'DETAILS' && walk.open === false) return true;
      walk = walk.parentElement;
    }
    return false;
  }

  externalItemsCache = g('/api/item').items;
  decisionsCache = g('/api/decision').decisions;
  showView('attention');
  renderAttention();

  var decision = section('NEEDS_DECISION');
  var notices = section('INFORMATIONAL');
  var decisionCards = decision.querySelectorAll('[data-attention-index]');
  var noticeCards = notices.querySelectorAll('[data-attention-index]');
  must(decisionCards.length === 1, 'expected exactly one item needing a decision, saw ' + decisionCards.length);
  must(noticeCards.length === 20, 'expected twenty notices, saw ' + noticeCards.length);

  // 1. Nothing was deleted: every notice is in the page, and none of them is
  //    being shown while the fold is closed.
  for (var i = 0; i < noticeCards.length; i++) {
    must(insideClosedFold(noticeCards[i]), 'notice ' + i + ' is not inside a closed fold');
    // BARE, deliberately: the claim is exactly the one the default form makes —
    // the card is skipped by the closed fold's content-visibility. It is also
    // the safe direction for it, since the default over-reports visibility: a
    // fold that stopped folding fails here loudly rather than passing quietly.
    must(!noticeCards[i].checkVisibility(), 'notice ' + i + ' is visible while the fold is closed');
  }
  // 2. And the one decision is — and this claim is "a person can see it", so it
  //    is asked with all three options on.
  must(reallyVisible(decisionCards[0]), 'the item needing a decision is not visible at all');

  // 3. The whole point, measured rather than asserted: the section that needs
  //    a person takes more of the first screen than the twenty that do not.
  var decisionBox = decision.getBoundingClientRect();
  var noticeBox = notices.getBoundingClientRect();
  must(
    decisionBox.height > noticeBox.height * 2,
    'one decision (' + Math.round(decisionBox.height) + 'px) does not dominate twenty notices (' +
      Math.round(noticeBox.height) + 'px)'
  );
  must(decisionBox.top < noticeBox.top, 'the notices are drawn above the decision');
  // The empty group between them keeps its heading and its zero and costs one
  // line, not a block (D.8).
  var empty = section('WORTH_REVIEWING');
  must(reallyVisible(empty), 'an empty group vanished, which a failed load also looks like');
  must(empty.textContent.indexOf('0') !== -1, 'an empty group dropped its zero');
  must(empty.getBoundingClientRect().height < decisionBox.height / 3, 'an empty group still reserves a block of space');

  // 4. The count is visible while the section is folded.
  var summary = notices.querySelector('summary');
  must(summary, 'the folded group has no summary to read or to click');
  must(reallyVisible(summary), 'the heading of the folded group is not shown');
  must(summary.textContent.indexOf('20') !== -1, 'the folded group does not say how many it holds');

  // 5. A click opens it, and the notices come back — nothing was hidden from
  //    the person who wants them.
  summary.click();
  must(!insideClosedFold(noticeCards[0]), 'clicking the summary did not open the fold');
  must(reallyVisible(noticeCards[0]), 'the notices did not come back when the fold was opened');
  must(
    notices.getBoundingClientRect().height > noticeBox.height * 10,
    'the opened section is no taller than the folded one, so the fold folds nothing'
  );
  // What is NOT checked here, and why. The page records the click in
  // attentionInformationalOpen from the <details> element's own toggle event,
  // and that event is fired ASYNCHRONOUSLY — measured here on 2026-09-07: the
  // variable is still false on the line after summary.click(). This snippet is
  // eval'd synchronously and only a synchronous throw is reported, so the
  // recording and the survives-a-redraw property are held by
  // tests/attention-view.test.js, which dispatches that event directly. What a
  // real browser is needed for, and what is asserted above, is the layout.

  // 6. The diagnostic toggle is below everything, not above it.
  var toggle = document.querySelector('.attention-toggle');
  must(toggle, 'the diagnostic toggle is gone');
  must(
    toggle.getBoundingClientRect().top > decisionBox.top,
    'the diagnostic toggle is still in the first reading position'
  );
})()`;

describe('the task board keeps its controls to itself, and the round trip loses nothing (T-0514)', () => {
  it('every task-only control is really gone on ATTENTION, and every filter comes back', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip('no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser())');
      return;
    }
    const root = makeBusyRoot();
    const backlog = path.join(root, 'doc', 'backlog.md');
    // The one task every filter below keeps, so the drawing that has to survive
    // the round trip is not an empty board.
    fs.appendFileSync(
      backlog,
      '## T-0099 · Major · hydrology culvert bug\n\n- type: bug\n- status: open\n- labels: docs\n- depends: T-0001\n\n'
    );
    acceptItem(backlog, buildFullEnvelopeItem());
    acceptItem(backlog, buildSparseEnvelopeItem());
    for (let i = 0; i < 12; i++) {
      acceptItem(backlog, buildSparseEnvelopeItem({ item_id: `filler-${i}` }));
    }
    await drive(shot, browser, root, ROUND_TRIP_SNIPPET, 'round-trip');
  });

  it('a populated board with no doc/items.md shows nothing new and reports nothing wrong (S1)', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip('no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser())');
      return;
    }
    const root = makeBusyRoot(6);
    assert.ok(!fs.existsSync(path.join(root, 'doc', 'items.md')), 'the S1 project must have no item store at all');
    await drive(shot, browser, root, KANBAN_ONLY_SNIPPET, 'kanban-only');
  });
});

describe('the inbox expresses scarcity in a real browser (T-0517)', () => {
  it('one decision takes the screen, twenty notices take a line, and a click brings them back', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip(
        'no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser()); ' +
          'the fake-DOM proofs in tests/attention-view.test.js still ran, but this one — ' +
          'the only proof that the fold actually removes the notices from the layout — did not'
      );
      return;
    }
    const root = makeRoot();
    const backlog = path.join(root, 'doc', 'backlog.md');
    // The shape the card was filed against: ONE item that needs a decision and
    // twenty that do not.
    acceptItem(backlog, buildFullEnvelopeItem());
    for (let i = 1; i <= 20; i++) {
      acceptItem(backlog, {
        schema_version: SCHEMA_VERSION,
        producer: `relay-${i}`,
        item_id: `inf-${i}`,
        statement: `batch ${i} was filed`,
        context: { kind: 'attention-item', category: 'informational' },
      });
    }
    await drive(shot, browser, root, DENSITY_SNIPPET, 'density');
  });
});

// T-0518. Three things about the detail that only a real browser answers, and
// that the fake DOM in tests/helpers/ui-harness.js cannot: whether the decision
// controls are ON the first screen, whether a closed <details> really removes
// its body from what a person sees, and whether a hostile string a person typed
// is text when the browser's own parser has read it back.
//
// checkVisibility() and not getClientRects(), for the reason the density
// snippet above states: a closed <details> keeps a laid-out rect, because
// content-visibility SKIPS its subtree rather than removing it. And the strict
// form of it, reallyVisible(), wherever the claim is that a person can see the
// thing rather than that the fold hides it (tests/helpers/visibility.js).
const DETAIL_SNIPPET = `(function(){
  function must(cond, msg){ if (!cond) throw new Error('T-0518: FAILED - ' + msg); }
  function g(u){
    var x = new XMLHttpRequest();
    x.open('GET', u, false);
    x.send(null);
    if (x.status !== 200) throw new Error('T-0518: GET ' + u + ' answered ' + x.status);
    return JSON.parse(x.responseText);
  }
  ${REALLY_VISIBLE}
  externalItemsCache = g('/api/item').items;
  decisionsCache = g('/api/decision').decisions;
  showView('attention');
  renderAttention();

  // Item 0 is the market-like fixture: every envelope key populated, which is
  // the WORST case for the fold because every section has a body.
  var overlay = openAttentionDetail(0);
  must(overlay, 'the detail did not open');
  var panel = overlay.querySelector('.panel');
  must(panel.scrollTop === 0, 'the detail opened already scrolled, so "above the fold" would mean nothing');
  var visibleBottom = panel.getBoundingClientRect().bottom;

  // 1. ABOVE THE FOLD, measured: every one of the three decision controls is
  //    inside the panel's visible box, with nothing scrolled.
  var controls = panel.querySelectorAll('[data-attention-submit]');
  must(controls.length === 3, 'expected three decision controls, saw ' + controls.length);
  for (var i = 0; i < controls.length; i++) {
    var r = controls[i].getBoundingClientRect();
    must(reallyVisible(controls[i]), 'decision control ' + i + ' is not visible at all');
    must(
      r.bottom <= visibleBottom,
      'the decision controls are below the fold: control ' + i + ' ends at ' + Math.round(r.bottom) +
        ', the panel is visible to ' + Math.round(visibleBottom) +
        ' (the sections above it are too tall)'
    );
  }
  // ... and the heading that names it, so what is on screen is the section and
  // not three loose buttons.
  var head = panel.querySelector('.attention-decision-head');
  must(head && reallyVisible(head), 'the decision section has no visible heading');
  must(head.getBoundingClientRect().bottom <= visibleBottom, 'the decision heading is below the fold');

  // 2. Everything D.9 collapses is collapsed, and every one of them opens.
  var folds = panel.querySelectorAll('details');
  must(folds.length === 5, 'expected five collapsed sections, saw ' + folds.length);
  var names = [];
  for (var j = 0; j < folds.length; j++) {
    var fold = folds[j];
    names.push(fold.querySelector('summary').textContent.trim());
    must(fold.open === false, 'the "' + names[j] + '" section is open on first draw');
    must(reallyVisible(fold.querySelector('summary')), 'the "' + names[j] + '" summary is not shown');
    var body = fold.children[1];
    must(body, 'the "' + names[j] + '" section has nothing behind its summary');
    // BARE, deliberately: the claim is about the closed <details> itself, whose
    // body is skipped by content-visibility and still reports a rect. That is
    // precisely what the default form answers, and it is the safe direction for
    // it — over-reporting visibility makes a fold that stopped folding fail.
    must(!body.checkVisibility(), 'the "' + names[j] + '" body is visible while the section is closed');
    fold.querySelector('summary').click();
    must(fold.open === true, 'clicking the "' + names[j] + '" summary did not open it');
    must(reallyVisible(body), 'the "' + names[j] + '" body did not come back when it was opened');
  }
  must(
    names.join(' | ') === 'Evidence | Provenance / trust | Source | Technical details | Raw payload',
    'the collapsed sections are not D.9\\'s, in D.9\\'s order: ' + names.join(' | ')
  );

  // 3. The decision a hostile actor recorded is TEXT. The record was written
  //    through the real store before the board was started, so this is the
  //    stored-XSS path this surface actually has. It is on the OTHER item: an
  //    item that already carries a decision draws no open form, which is what
  //    the three controls above were counted on.
  closeTop();

  // 2b. THE TRUST CUE IS ON THE CARD, in a browser rather than in a string
  //     (T-0519). What is asserted is the TEXT of each chip with its css
  //     class thrown away, so a build that kept four hues and gave them one
  //     word goes red here as well as in the fake DOM.
  var cards = document.querySelectorAll('.attention-card');
  must(cards.length >= 2, 'expected both fixtures on the inbox, saw ' + cards.length);
  var seen = {};
  for (var c = 0; c < cards.length; c++) {
    var chips = cards[c].querySelectorAll('.attention-trust-chip');
    must(chips.length > 0, 'a card carrying evidence drew no trust chip');
    for (var k = 0; k < chips.length; k++) {
      must(reallyVisible(chips[k]), 'a trust chip is on the card but is not visible');
      var word = chips[k].firstChild ? String(chips[k].firstChild.textContent).trim() : '';
      must(word.length > 0, 'a trust chip carries a colour and no word');
      var num = chips[k].querySelector('.attention-trust-n');
      must(num && /^[0-9]+$/.test(num.textContent.trim()), 'a trust chip carries no count');
      seen[word] = true;
    }
  }
  // The two fixtures between them carry all four classes, so all four words
  // were on screen at once.
  var words = Object.keys(seen).sort();
  must(words.length === 4, 'expected four distinct class words across the two cards, saw: ' + words.join(', '));

  var decided = openAttentionDetail(1);
  must(decided, 'the decided item did not open');
  panel = decided.querySelector('.panel');
  must(!panel.querySelector('[data-attention-form]'), 'a decided item drew an open form');
  // The element checks come FIRST: when escaping is dropped the hostile string
  // stops being text, so a text check would report "it was not drawn" rather
  // than the injection it actually is.
  must(!panel.querySelector('img'), 'a hostile actor became an element');
  must(!panel.querySelector('script'), 'a hostile note became a script element');
  must(!document.querySelector('#xss-actor') && !document.querySelector('#xss-reason'), 'an injected id reached the document');
  must(!window.xss && !window.xss2, 'an injected handler ran');
  var text = panel.textContent;
  must(text.indexOf('<img src=x onerror=') !== -1, 'the hostile actor was not drawn at all, so nothing was proved');
  must(text.indexOf('</script>') !== -1, 'the hostile note was not drawn at all, so nothing was proved');
})()`;

describe('the detail puts the decision on the first screen and everything else behind a disclosure (T-0518)', () => {
  it('the three controls are above the fold at 1400x900, every fold is closed, and each one opens', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip(
        'no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser()); ' +
          'the fake-DOM proofs in tests/attention-view.test.js still ran, but this one — ' +
          'the only measurement of whether the decision is actually on the first screen — did not'
      );
      return;
    }
    const root = makeRoot();
    const backlog = path.join(root, 'doc', 'backlog.md');
    acceptItem(backlog, buildFullEnvelopeItem());
    acceptItem(backlog, buildSparseEnvelopeItem());
    // A decision whose actor and whose note are both hostile, written through
    // the real append-only store against the market fixture's own subject id.
    appendDecision(backlog, {
      actor: '<img src=x onerror="window.xss=1" id="xss-actor">',
      subject: { kind: 'item', id: itemSubjectId(buildSparseEnvelopeItem()) },
      type: 'note',
      reason: '</script><script id="xss-reason">window.xss2=1</script>',
    });
    await drive(shot, browser, root, DETAIL_SNIPPET, 'detail');
  });
});

describe('the two views really swap in a real browser (T-0510)', () => {
  it('hiding a region actually removes it from the page, both ways', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip(
        'no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser()); ' +
          'the fake-DOM proofs in tests/attention-view.test.js still ran, but this one — ' +
          'the only proof that a hidden region is not displayed — did not'
      );
      return;
    }

    const root = makeRoot();
    const backlog = path.join(root, 'doc', 'backlog.md');
    acceptItem(backlog, buildFullEnvelopeItem());
    acceptItem(backlog, buildSparseEnvelopeItem());

    const outDir = tempDir('briefboard-attention-browser-out-');
    activeRoots.push(outDir);

    const result = await shot.run({
      argv: ['--eval', CHECK_SNIPPET, '--out', path.join(outDir, 'view.png'), '--browser', browser],
      env: { ...process.env, AGENTBOARD_ROOT: root },
      log: () => {},
    });

    assert.ok(result, 'the capture produced no result');
    assert.ok(fs.existsSync(result.file), 'the capture reported success but left no picture');
  });
});

// ===========================================================================
// T-0520: the surface at three widths, and under a keyboard
// ===========================================================================

/**
 * The prelude every snippet below shares: both stores read with blocking XHRs
 * and handed to the page's own renderer, then a few instruments the checks
 * need.
 *
 * `attentionLoadSeq` is stepped past the load `showView` has just started. That
 * load repaints the whole region when it lands, and its repaint destroys what
 * the snippet set up — measured while photographing a focus ring for this card:
 * the ring was computed, `matches(':focus-visible')` was true, and the picture
 * showed an undisturbed board, because the fetch resolved between the snippet
 * and the capture and rebuilt the card the focus was on. A synchronous snippet
 * cannot be interrupted mid-way, so this is not about the assertions; it is
 * about everything that has to still be true at the moment the picture, or the
 * next frame, is taken.
 */
const PRELUDE = `
  function must(cond, msg){ if(!cond) throw new Error('T-0520: FAILED - ' + msg); }
  function g(u){
    var x = new XMLHttpRequest();
    x.open('GET', u, false);
    x.send(null);
    if (x.status !== 200) throw new Error('T-0520: GET ' + u + ' answered ' + x.status);
    return JSON.parse(x.responseText);
  }
  function draw(){
    externalItemsCache = g('/api/item').items;
    decisionsCache = g('/api/decision').decisions;
    showView('attention');
    attentionLoadSeq = attentionLoadSeq + 1000;
    renderAttention();
  }
  function px(n){ return Math.round(n); }
  // reallyVisible(el) — all three options on, for every claim that a person can
  // see something. The default form cannot make that claim: the account, and
  // the Chrome measurement behind it, is in tests/helpers/visibility.js (T-0538).
  ${REALLY_VISIBLE}
  // The accessible name, computed the way the name is actually resolved: an
  // explicit label first, then a referenced one, then the control's <label>,
  // then the contents. \`title\` is LAST and is counted as a name of last
  // resort, exactly as the specification treats it.
  function accName(el){
    var l = el.getAttribute('aria-label');
    if (l && l.trim()) return l.trim();
    var by = el.getAttribute('aria-labelledby'), out = '';
    if (by) {
      by.split(/\\s+/).forEach(function(id){ var e = document.getElementById(id); if (e) out += ' ' + e.textContent; });
      if (out.trim()) return out.trim();
    }
    if (el.id) {
      var lab = document.querySelector('label[for="' + el.id + '"]');
      if (lab && lab.textContent.trim()) return lab.textContent.trim();
    }
    var wrap = el.closest && el.closest('label');
    if (wrap && wrap.textContent.trim()) return wrap.textContent.trim();
    if (el.textContent && el.textContent.trim()) return el.textContent.trim();
    if (el.title && el.title.trim()) return el.title.trim();
    if (el.value && String(el.value).trim()) return String(el.value).trim();
    return '';
  }
  var FOCUSABLE = 'a[href],button,input,select,textarea,summary,[tabindex]';
  // Hidden by an ancestor, found by WALKING UP. A computed display on a
  // descendant of a display:none element still reports the descendant's own
  // value — the trap that let the task board stay on screen under the inbox
  // through every passing assertion in T-0510.
  function hiddenSomewhere(el){
    var walk = el;
    while (walk) { if (walk.hidden === true) return true; walk = walk.parentElement; }
    return false;
  }
`;

/**
 * NO PAGE-LEVEL SIDEWAYS SCROLL, and the measurement that actually bites.
 *
 * `document.documentElement.scrollWidth` is the criterion's own instrument and
 * it is nearly blind here: <main> carries `overflow: auto`, so anything too
 * wide inside it scrolls <main> and never the document. Measured on this board
 * before the repair, at a 496px viewport: the document reported 496 against a
 * client width of 496 while <main> reported 672 — a third of the surface off
 * the right-hand edge, with the document-level check green. Both are asserted;
 * the second is the one that can fail.
 */
const RESPONSIVE_SNIPPET = `(function(){
  ${PRELUDE}
  draw();
  var de = document.documentElement, main = document.querySelector('main');
  must(main, 'there is no <main>');
  must(de.scrollWidth <= de.clientWidth + 1,
    'the page scrolls sideways at ' + innerWidth + 'px: document ' + px(de.scrollWidth) + ' > ' + px(de.clientWidth));
  must(main.scrollWidth <= main.clientWidth + 1,
    'the attention surface scrolls sideways at ' + innerWidth + 'px: <main> ' + px(main.scrollWidth) +
      ' > ' + px(main.clientWidth) + ' (the document does not, because <main> is the scroller)');

  // Not vacuous: the seeded store carries an identifier with no break
  // opportunity in it, and a card drawing it is on screen.
  var region = document.getElementById('attention');
  must(region.textContent.indexOf('${'z'.repeat(40)}') !== -1,
    'the unbreakable identifier is not on the surface, so nothing was measured');

  // And nothing INSIDE the region reaches past it either — an overflow can be
  // painted outside a box without moving a scrollbar.
  var edge = region.getBoundingClientRect().right;
  var worst = null;
  Array.prototype.forEach.call(region.querySelectorAll('*'), function(el){
    var r = el.getBoundingClientRect();
    if (r.width > 0 && r.right > edge + 1 && (!worst || r.right > worst.right)) worst = { el: el, right: r.right };
  });
  must(!worst, worst && ('a .' + String(worst.el.className).split(' ')[0] + ' ends at ' + px(worst.right) +
    ', past the region at ' + px(edge) + ', at ' + innerWidth + 'px'));

  // The three tones are still three: the card that needs a decision is bigger
  // than the ones that do not, at every width.
  var decision = document.querySelector('[data-attention-group="NEEDS_DECISION"] .attention-card');
  var review = document.querySelector('[data-attention-group="WORTH_REVIEWING"] .attention-card');
  must(decision && review, 'the two groups the tones separate were not both drawn');
  must(reallyVisible(decision) && reallyVisible(review), 'a card is on the surface and not visible');
  must(getComputedStyle(decision).borderLeftWidth !== getComputedStyle(review).borderLeftWidth,
    'the primary tone lost its border at ' + innerWidth + 'px, so the groups differ by colour alone');

  // A card is a touch target and stays one.
  var cards = document.querySelectorAll('.attention-card');
  for (var i = 0; i < cards.length; i++) {
    // BARE, deliberately, and this one is a FILTER rather than an assertion:
    // what it excludes is the cards inside the closed informational fold, which
    // have no height a finger could hit because their layout is skipped. That
    // is exactly the question the default form answers. Asking reallyVisible()
    // here would make the filter stricter and the loop emptier — the wrong
    // direction for a filter, since a card nobody can see would be excused from
    // the touch-target rule instead of measured against it.
    if (!cards[i].checkVisibility()) continue;
    var h = cards[i].getBoundingClientRect().height;
    must(h >= 40, 'a card is ' + px(h) + 'px tall at ' + innerWidth + 'px, which no finger hits');
  }
})()`;

/**
 * The DETAIL at the same widths. The panel is inside a `position: fixed`
 * overlay, which contributes nothing to the document's own scrollable overflow
 * — so the document-level criterion cannot see this screen at all, and the
 * panel's own scroll width is the only thing that can.
 *
 * Item 2 is the constructed one: an unbreakable producer name, item id,
 * statement, reason, confidence, evidence ref and context key. Item 0 is the
 * market fixture, whose `markers` is real nested content.
 */
const DETAIL_WIDTH_SNIPPET = `(function(){
  ${PRELUDE}
  draw();

  function openAll(overlay){
    var folds = overlay.querySelectorAll('details');
    for (var i = 0; i < folds.length; i++) folds[i].open = true;
    return folds;
  }
  function panelOf(overlay){ return overlay.querySelector('.panel'); }
  function checkPanel(overlay, what){
    var panel = panelOf(overlay);
    must(panel.scrollWidth <= panel.clientWidth + 1,
      what + ' scrolls sideways at ' + innerWidth + 'px: panel ' + px(panel.scrollWidth) + ' > ' + px(panel.clientWidth));
    var edge = panel.getBoundingClientRect().right;
    var worst = null;
    Array.prototype.forEach.call(panel.querySelectorAll('*'), function(el){
      var r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > edge + 1 && (!worst || r.right > worst.right)) worst = { el: el, right: r.right };
    });
    must(!worst, worst && (what + ': a <' + worst.el.tagName + '> ends at ' + px(worst.right) +
      ', past the panel at ' + px(edge) + ', at ' + innerWidth + 'px'));
    return panel;
  }

  // 1. The constructed identifier, every fold open.
  var over = openAttentionDetail(2);
  must(over, 'the constructed item did not open');
  openAll(over);
  var panel = checkPanel(over, 'the unbreakable identifier');
  must(panel.textContent.indexOf('${'z'.repeat(40)}') !== -1,
    'the unbreakable identifier is not in the detail, so nothing was measured');

  // The raw payload holds that identifier, and it SCROLLS rather than breaking
  // it: a stored payload is read by copying it, and a token broken mid-way to
  // fit is no longer what was stored. This is the assertion that the wrapping
  // rule the rest of the surface has is deliberately turned OFF here.
  var raw = panel.querySelector('.attention-raw .item-json');
  must(raw, 'the raw payload block is gone');
  must(raw.scrollWidth > raw.clientWidth + 1,
    'the raw payload broke the unbreakable identifier to fit instead of scrolling it');
  must(raw.getBoundingClientRect().right <= panel.getBoundingClientRect().right + 1,
    'the raw payload reaches past the panel at ' + innerWidth + 'px');

  // The key/value pairs reflow: two columns where there is room, and one line
  // each where there is not.
  var dt = panel.querySelector('.meta dt'), dd = dt.nextElementSibling;
  var stacked = dd.getBoundingClientRect().top > dt.getBoundingClientRect().top + 1;
  must(innerWidth <= 620 ? stacked : !stacked,
    'the key/value pairs are ' + (stacked ? 'stacked' : 'side by side') + ' at ' + innerWidth + 'px');
  closeTop();

  // 2. The market fixture, whose nested block is the one named in the brief.
  over = openAttentionDetail(0);
  openAll(over);
  panel = checkPanel(over, 'the market fixture');
  var blocks = panel.querySelectorAll('.item-json');
  must(blocks.length >= 2, 'expected the producer block and the raw payload, saw ' + blocks.length);
  var markers = null;
  for (var b = 0; b < blocks.length; b++) {
    if (blocks[b].textContent.indexOf('drift_mm') !== -1 && !blocks[b].closest('.attention-raw')) markers = blocks[b];
  }
  must(markers, 'the market fixture\\'s nested markers block is not drawn under Technical details');
  must(reallyVisible(markers), 'the markers block is drawn and not visible');
  // It scrolls INSIDE its own container rather than widening the page: the
  // element is its own scroll container, and its box ends inside the panel.
  var flow = getComputedStyle(markers).overflowX;
  must(flow === 'auto' || flow === 'scroll', 'the markers block is not its own scroll container (overflow-x: ' + flow + ')');
  must(markers.getBoundingClientRect().right <= panel.getBoundingClientRect().right + 1,
    'the markers block reaches past the panel at ' + innerWidth + 'px');

  // 3. The three decision controls are usable here, whatever the width. Above
  //    the fold is T-0518's measurement at 1400x900 and is NOT restated: at a
  //    narrow width the sections above them are taller and the panel scrolls.
  //    What this holds is that they are drawn, visible, reachable and big
  //    enough to hit.
  var controls = panel.querySelectorAll('[data-attention-submit]');
  must(controls.length === 3, 'expected three decision controls, saw ' + controls.length);
  var words = {};
  for (var c = 0; c < controls.length; c++) {
    var el = controls[c], r = el.getBoundingClientRect();
    must(el.tagName === 'BUTTON', 'a decision control is a <' + el.tagName + '>');
    must(reallyVisible(el), 'decision control ' + c + ' is not visible at ' + innerWidth + 'px');
    // The touch size is the narrow width's own rule, and only the narrow
    // width's: the wide layout is where T-0518 measured the three controls onto
    // the first screen, and growing them there would move that measurement.
    // Measured 2026-09-07: 24px wide, 36px narrow.
    must(r.height >= (innerWidth <= 620 ? 32 : 20),
      'decision control ' + c + ' is ' + px(r.height) + 'px tall at ' + innerWidth + 'px');
    must(r.right <= panel.getBoundingClientRect().right + 1, 'decision control ' + c + ' is off the panel');
    must(el.textContent.trim().length > 0, 'a decision control is a colour with no word on it');
    words[el.textContent.trim()] = true;
  }
  must(Object.keys(words).length === 3, 'the three decision types do not carry three different words');
  closeTop();
})()`;

describe('the attention surface holds together at three widths (T-0520, gate U10)', () => {
  const WIDTHS = [
    { width: 1440, height: 900, what: 'a wide desktop' },
    { width: 1024, height: 900, what: 'a laptop' },
    // The narrowest a real Chrome window reaches on this machine. Measured
    // 2026-09-07: `--window-size=390` produces an innerWidth of 504 and a
    // 390px-wide PNG of it — a CROP of a wider page, which reads exactly like
    // an overflow defect. 479px is the floor with any device scale factor, in
    // old and new headless alike, so a true phone width cannot be photographed
    // here at all (filed separately). The snippets print the innerWidth they
    // actually measured, and the check below refuses to pass for a viewport
    // that is not narrow.
    { width: 522, height: 900, what: 'the narrowest window this machine draws' },
  ];

  for (const size of WIDTHS) {
    it(`the inbox draws inside the page at ${size.what} (${size.width}px)`, async (t) => {
      const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
      const browser = shot.findBrowser();
      if (!browser) {
        t.skip('no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser())');
        return;
      }
      await drive(shot, browser, responsiveRoot(), RESPONSIVE_SNIPPET, `responsive-${size.width}`, size);
    });

    it(`the detail draws inside the panel at ${size.what} (${size.width}px)`, async (t) => {
      const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
      const browser = shot.findBrowser();
      if (!browser) {
        t.skip('no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser())');
        return;
      }
      await drive(shot, browser, responsiveRoot(), DETAIL_WIDTH_SNIPPET, `detail-${size.width}`, size);
    });
  }

  it('the narrow run really was narrow, and the wide one really was wide', async (t) => {
    // The check that keeps the three runs above from being three runs at one
    // width: Chrome clamps a window it will not draw, silently, and a clamped
    // run looks exactly like a run that passed.
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip('no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser())');
      return;
    }
    const root = responsiveRoot();
    const snippet = (max) => `(function(){
      ${PRELUDE}
      draw();
      must(innerWidth <= ${max}, 'this run measured a ${max}px-or-narrower viewport at innerWidth ' + innerWidth);
    })()`;
    await drive(shot, browser, root, snippet(600), 'narrow-really', { width: 522, height: 900 });
    const wide = `(function(){
      ${PRELUDE}
      draw();
      must(innerWidth >= 1200, 'the wide run measured innerWidth ' + innerWidth);
    })()`;
    await drive(shot, browser, root, wide, 'wide-really', { width: 1440, height: 900 });
  });
});

// T-0130 for the two snippets above. Each was made to fail by putting the
// defect back into ui/index.html by hand and running this file; no breakage is
// part of any commit.
//
//   the surface        `overflow-wrap: anywhere` turned back to `normal` failed
//                      all three widths, the widest with "the attention surface
//                      scrolls sideways at 1422px: <main> 1848 > 1422". The
//                      document-level assertion stayed GREEN on every one of
//                      them, which is why both are made.
//   the detail         the same removal failed all three detail runs, "the
//                      unbreakable identifier scrolls sideways at 504px: panel
//                      2076 > 470".
//   the raw payload    `.attention-detail .item-json { overflow-wrap: normal }`
//                      removed — so the block wraps the identifier instead of
//                      scrolling it — failed all three with "the raw payload
//                      broke the unbreakable identifier to fit".
//   the reflow         the narrow rule that stacks a key over its value removed
//                      failed the 504px run with "the key/value pairs are side
//                      by side at 504px", and only that run.
//   the touch size     `min-height: 36px` removed from the narrow decision
//                      controls failed with "decision control 0 is 25px tall at
//                      504px", and only the narrow run.
//
// And the fixture itself was measured rather than assumed. At 40 characters the
// unbreakable identifier was too short to overflow anything: the whole surface
// check passed at all three widths with the wrapping rule REMOVED, which is a
// test that could not fail. It is 260 characters because that is what it takes
// to exceed the widest of the three viewports (T-0182).

/**
 * ACCESSIBILITY over the finished markup, on the surface and in the dialog.
 *
 * THREE instruments, and they are not interchangeable. `getClientRects()`
 * answers for the `hidden` attribute, which is `display: none` and removes the
 * box. The bare `checkVisibility()` answers for a closed <details>, whose
 * content is SKIPPED by content-visibility and still reports a real rect.
 * `reallyVisible()` — the same call with all three options on — is the only one
 * of them that answers "a person can see this", and it is the only one that
 * sees `visibility: hidden` and `opacity: 0` (tests/helpers/visibility.js).
 * This surface has all three kinds of hiding on it, and one of them is
 * DELIBERATE: `.visually-hidden` is off the screen ON PURPOSE and still in the
 * accessibility tree, so the assertion about it is the one place here where the
 * bare form is what the claim actually needs. Every assertion below says which
 * of the three it is making.
 */
const A11Y_SNIPPET = `(function(){
  ${PRELUDE}
  draw();
  var region = document.getElementById('attention');

  // 1. THE REGION IS A LANDMARK. An unnamed <section> is none at all, so there
  //    was nothing to jump to and nothing announced on arriving.
  var named = region.getAttribute('aria-labelledby');
  must(named, 'the attention region carries no accessible name');
  var heading = document.getElementById(named);
  must(heading, 'the region is labelled by #' + named + ', which is not in the page');
  must(heading.textContent.trim().length > 0, 'the region is labelled by an empty element');
  must(heading.tagName === 'H2', 'the region is named by a <' + heading.tagName + '> and not a heading');

  // 2. EVERY GROUP IS A HEADING, the folded one included.
  var groups = region.querySelectorAll('[data-attention-group]');
  must(groups.length === 4, 'expected the four groups, saw ' + groups.length);
  for (var i = 0; i < groups.length; i++) {
    var h = groups[i].querySelector('h3');
    must(h, 'the ' + groups[i].getAttribute('data-attention-group') + ' group has no heading');
    must(h.textContent.trim().length > 0, 'a group heading is empty');
  }

  // 3. EVERY INTERACTIVE ELEMENT, enumerated rather than sampled: a semantic
  //    control, with a name.
  var interactive = region.querySelectorAll(FOCUSABLE + ',[role],[onclick]');
  var SEMANTIC = { BUTTON: 1, A: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1, SUMMARY: 1 };
  var counted = 0;
  Array.prototype.forEach.call(interactive, function(el){
    must(SEMANTIC[el.tagName],
      'a <' + el.tagName + ' class="' + el.className + '"> is interactive on the attention surface');
    must(accName(el).length > 0, 'a <' + el.tagName + ' class="' + el.className + '"> has no accessible name');
    must(!el.hasAttribute('onclick'), 'a control carries an inline onclick');
    must(el.tabIndex >= 0 || el.disabled, 'a <' + el.tagName + '> control cannot be reached by Tab');
    counted++;
  });
  must(counted >= 4, 'only ' + counted + ' interactive elements were found, so the enumeration is empty');

  // No positive tabindex anywhere: Tab order is document order.
  Array.prototype.forEach.call(region.querySelectorAll('[tabindex]'), function(el){
    must(Number(el.getAttribute('tabindex')) <= 0, 'a positive tabindex reorders the keyboard');
  });

  // 4. THE KEYBOARD REACHES THE FOLD, THE CARDS AND THE CONTROLS, in document
  //    order, and every one of them shows where it is.
  function focusRing(el){
    var before = getComputedStyle(el);
    var was = before.outline + '|' + before.boxShadow;
    el.focus();
    must(document.activeElement === el, 'a <' + el.tagName + '> would not take focus');
    var after = getComputedStyle(el);
    var now = after.outline + '|' + after.boxShadow;
    must(now !== was, 'a <' + el.tagName + ' class="' + el.className + '"> shows nothing when it is focused');
    must(after.outlineStyle !== 'none' || after.boxShadow !== 'none',
      'a <' + el.tagName + '> has no focus indicator at all');
  }
  var summary = region.querySelector('.attention-fold > summary');
  must(summary, 'the folded group has no summary for the keyboard');
  focusRing(summary);
  var firstCard = region.querySelector('.attention-card');
  focusRing(firstCard);
  var toggle = region.querySelector('[data-attention-show-hidden]');
  must(toggle && toggle.tagName === 'INPUT', 'the diagnostic toggle is not a real checkbox');
  must(accName(toggle).length > 0, 'the diagnostic toggle has no accessible name');

  // The fold opens from the keyboard and the cards inside it become reachable.
  // The <details> toggle event is ASYNCHRONOUS, so what is asserted here is the
  // element's own \`open\` and the layout, never a variable the event feeds.
  var folded = region.querySelector('.attention-fold');
  var hiddenCard = folded.querySelector('.attention-card');
  // BARE, deliberately: the claim is the closed fold's content-visibility, which
  // is what the default form answers and all this one needs. It over-reports
  // visibility, so a fold that stopped folding fails here rather than passing.
  must(!hiddenCard.checkVisibility(), 'a card in a closed fold is already visible');
  summary.click();
  must(folded.open === true, 'the summary did not open the fold');
  must(reallyVisible(hiddenCard), 'the cards did not come back when the fold opened');
  focusRing(hiddenCard);
  summary.click();

  // The order is document order, which is the order the surface reads in: the
  // group heading before the cards it holds, and the diagnostic last of all.
  var order = Array.prototype.slice.call(region.querySelectorAll(FOCUSABLE));
  must(order[order.length - 1] === toggle, 'the keyboard reaches the diagnostic toggle before something else');
  must(order.indexOf(summary) >= 0 && order.indexOf(hiddenCard) > order.indexOf(summary),
    'the keyboard reaches a folded card before the fold that holds it');
  must(order.indexOf(firstCard) < order.indexOf(summary),
    'the keyboard reaches the folded notices before the item that needs a decision');

  // 5. COLOUR IS NEVER THE SOLE SIGNAL (D.13), one check per category.
  //    a. the group: its own word, and for the primary tone a border as well.
  var seenGroups = {};
  for (var gi = 0; gi < groups.length; gi++) {
    var head = groups[gi].querySelector('h3').textContent.replace(/[0-9]/g, '').trim();
    must(head.length > 0, 'a group is drawn with a colour and no word');
    must(!seenGroups[head], 'two groups carry the same word: ' + head);
    seenGroups[head] = true;
  }
  //    b. the trust class: four words for four classes.
  var chipWords = {};
  Array.prototype.forEach.call(region.querySelectorAll('.attention-trust-chip'), function(chip){
    var word = chip.firstChild ? String(chip.firstChild.textContent).trim() : '';
    must(word.length > 0, 'a trust chip carries a colour and no word');
    must(accName(chip).length > word.length, 'a trust chip announces no more than the two runs of text glued together');
    chipWords[word] = true;
  });
  must(Object.keys(chipWords).length >= 3, 'fewer than three class words were on screen: ' + Object.keys(chipWords));
  //    c. the decision state: the absent one says so in words.
  var badge = region.querySelector('.attention-decision-badge');
  must(badge && badge.textContent.trim().length > 0, 'the decision state is a colour with no word');
  must(getComputedStyle(badge).borderStyle !== 'none', 'the decision state has no shape either');
  //    d. the view state: aria-pressed and the marker, not the fill.
  must(document.getElementById('open-items').getAttribute('aria-pressed') === 'true',
    'the current surface is not announced');
  must(document.getElementById('view-attention-mark').textContent !== '', 'the current surface carries no marker');

  // 6. NEITHER SURFACE IS IN THE ACCESSIBILITY TREE WHILE THE OTHER IS ACTIVE,
  //    over the finished markup, by the ancestor walk and by the box.
  must(hiddenSomewhere(document.getElementById('board')), 'the task board is not hidden by any ancestor on ATTENTION');
  must(document.getElementById('board').getClientRects().length === 0, 'the task board still occupies a box');
  must(!hiddenSomewhere(region), 'the attention region is hidden while it is the active surface');
  showView('board');
  must(hiddenSomewhere(region), 'the attention region is not hidden by any ancestor on TASKS');
  must(region.getClientRects().length === 0, 'the attention region still occupies a box on TASKS');
  Array.prototype.forEach.call(region.querySelectorAll(FOCUSABLE), function(el){
    must(el.getClientRects().length === 0, 'an attention control still occupies a box over the task board');
  });
  showView('attention');
})()`;

/**
 * THE DIALOG, which is where the focus rules are. Everything here was T-0510's
 * and is confirmed rather than rebuilt: the trap, the Esc handler, the inert
 * background, and the panel taking focus so the detail does not open scrolled
 * past what the person came to read.
 */
const DIALOG_A11Y_SNIPPET = `(function(){
  ${PRELUDE}
  draw();
  var card = document.querySelector('.attention-card');
  card.focus();

  var overlay = openAttentionDetail(0);
  var panel = overlay.querySelector('.panel');
  must(panel.getAttribute('role') === 'dialog', 'the detail is not a dialog');
  must(panel.getAttribute('aria-modal') === 'true', 'the dialog does not say it is modal');
  must(panel.getAttribute('aria-labelledby'), 'the dialog has no accessible name');
  must(document.activeElement === panel, 'the panel did not take focus, so the detail opens scrolled past its head');
  must(panel.scrollTop === 0, 'the detail opened already scrolled');

  // The background is inert, and its controls are unreachable.
  var main = document.querySelector('main');
  must(main.inert === true || main.hasAttribute('inert'), 'the page behind the dialog is not inert');
  var behind = document.getElementById('open-items');
  behind.focus();
  must(document.activeElement !== behind, 'a control behind the dialog took focus');

  // Every control in the dialog is semantic and named.
  var SEMANTIC = { BUTTON: 1, A: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1, SUMMARY: 1 };
  var controls = panel.querySelectorAll(FOCUSABLE + ',[role],[onclick]');
  var n = 0;
  Array.prototype.forEach.call(controls, function(el){
    if (el.getAttribute('role') === 'note' || el.getAttribute('role') === 'alert') return;
    must(SEMANTIC[el.tagName], 'a <' + el.tagName + ' class="' + el.className + '"> is interactive in the detail');
    must(accName(el).length > 0, 'a <' + el.tagName + ' class="' + el.className + '"> in the detail has no name');
    n++;
  });
  must(n >= 8, 'only ' + n + ' controls were enumerated in the detail');

  // Both form fields are named by a real <label for>, and each carries its rule
  // through aria-describedby rather than in the name.
  ['attention-actor', 'attention-reason'].forEach(function(id){
    var field = document.getElementById(id);
    must(field, 'the ' + id + ' field is gone');
    must(document.querySelector('label[for="' + id + '"]'), id + ' has no <label for>');
    var by = field.getAttribute('aria-describedby');
    must(by && document.getElementById(by), id + ' is described by nothing that is in the page');
  });

  // A focus indicator on each of the three kinds of control the dialog has.
  function ring(el){
    var was = getComputedStyle(el);
    var before = was.outline + '|' + was.boxShadow;
    el.focus();
    var now = getComputedStyle(el);
    must(now.outline + '|' + now.boxShadow !== before,
      'a <' + el.tagName + ' class="' + el.className + '"> shows nothing when it is focused');
  }
  ring(panel.querySelector('[data-attention-submit]'));
  ring(document.getElementById('attention-actor'));
  ring(document.getElementById('attention-reason'));
  ring(panel.querySelector('details > summary'));

  // THE TRAP: Tab from the last control comes back to the first, and Shift+Tab
  // from the first goes to the last. The handler is on the document, so a real
  // dispatched keydown is what exercises it.
  function tab(shift){
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: !!shift, bubbles: true, cancelable: true }));
  }
  // Every fold is IN the trap's own list. A <summary> the list does not know
  // about is read as "outside the dialog", and the Tab after it is sent back to
  // the first control — so a keyboard could reach the first fold of five and
  // never the second.
  var trapList = focusablesIn(panel);
  var summaries = panel.querySelectorAll('details > summary');
  must(summaries.length === 5, 'expected the five folds, saw ' + summaries.length);
  for (var s = 0; s < summaries.length; s++) {
    must(trapList.indexOf(summaries[s]) !== -1,
      'the trap does not know about the "' + summaries[s].textContent.trim() + '" fold, so a Tab from it starts over');
  }

  var focusables = Array.prototype.slice.call(panel.querySelectorAll(FOCUSABLE))
    .filter(function(el){ return !el.hasAttribute('disabled'); });
  must(focusables.length > 2, 'the dialog holds ' + focusables.length + ' focusable controls');
  focusables[focusables.length - 1].focus();
  tab(false);
  must(document.activeElement === focusables[0], 'Tab off the last control left the dialog');
  tab(true);
  must(document.activeElement === focusables[focusables.length - 1], 'Shift+Tab off the first control left the dialog');

  // ESC closes it, and focus goes back to the card that opened it.
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  must(!document.querySelector('.overlay'), 'Escape did not close the detail');
  must(document.activeElement === card, 'focus did not return to the card that opened the detail');
  must(!(main.inert === true || main.hasAttribute('inert')), 'the page stayed inert after the dialog closed');
})()`;

describe('the attention surface answers a keyboard and a screen reader (T-0520, gate U9)', () => {
  it('every control is semantic and named, every group is a heading, and colour is never alone', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip('no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser())');
      return;
    }
    await drive(shot, browser, responsiveRoot(), A11Y_SNIPPET, 'a11y');
  });

  it('the dialog keeps its trap, its Esc, its inert background and its focus on open', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip('no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser())');
      return;
    }
    await drive(shot, browser, responsiveRoot(), DIALOG_A11Y_SNIPPET, 'dialog-a11y');
  });
});

/**
 * THE NAV'S THIRD STATE, in a real browser and through the real read path
 * (T-0526). `/api/item` is made to fail for this page only; everything else,
 * including the runner's own report, goes on using the real fetch.
 */
const NAV_UNKNOWN_SNIPPET = `(function(){
  ${PRELUDE}
  var badge = document.getElementById('attention-badge');
  var tab = document.getElementById('open-items');
  var real = window.fetch;
  function state(){
    return {
      shown: getComputedStyle(badge).display !== 'none',
      hidden: badge.hidden === true,
      text: badge.textContent,
      unknown: badge.classList.contains('unknown'),
      name: tab.getAttribute('aria-label'),
      border: getComputedStyle(badge).borderStyle,
      background: getComputedStyle(badge).backgroundColor
    };
  }

  // The count, from the store as it is.
  externalItemsCache = g('/api/item').items;
  attentionError = '';
  paintViewSwitch();
  var counted = state();
  must(counted.text === '2', 'the seeded store does not put a count of two on the nav, it says "' + counted.text + '"');

  // THE READ FAILS, SYNCHRONOUSLY — and that is not a convenience, it is what
  // makes this snippet able to fail at all. Only a synchronous throw is
  // reported by the capture runner, so an assertion made in a setTimeout or a
  // .then() asserts nothing: an earlier draft of this check made every one of
  // its assertions inside a poll, and passed against a build with the whole
  // three-state repair taken back out.
  //
  // loadAttention() evaluates fetch() before its first await, so a fetch that
  // THROWS lands in the same catch a rejected promise does — the page's own
  // attention_unavailable path — and paintViewSwitch() runs before the call
  // returns. Nothing is stubbed except the one call.
  window.fetch = function(u){
    if (String(u).indexOf('/api/item') === 0) throw new Error('down');
    return real.apply(window, arguments);
  };
  loadAttention(true);
  window.fetch = real;

  var failed = state();
  must(attentionError, 'a failing /api/item left no error, so the state was never entered');
  must(failed.shown, 'the failed read drew nothing at all, which is what an empty inbox draws');
  must(failed.hidden === false, 'the mark is out of sight but still in the markup');
  must(failed.unknown, 'the failed state carries no class of its own');
  must(!/[0-9]/.test(failed.text), 'the failed state drew a number: "' + failed.text + '"');
  must(failed.text.trim().length > 0, 'the failed state drew an empty badge');
  must(failed.border !== counted.border || failed.background !== counted.background,
    'the two states are drawn identically except for the character in them');
  must(/could not read the item store/.test(failed.name), 'the tab does not say what it could not do: ' + failed.name);

  // And it goes back: the mark is a statement about the last read, not a state
  // the board gets stuck in.
  loadAttention(true);
})()`;

/**
 * And the U2 guard, in the browser, against a project with NO doc/items.md at
 * all: the read SUCCEEDS with an empty list there, so the mark can never fire
 * for the Kanban-only user gate U2 protects. Measured rather than assumed.
 */
const NAV_KANBAN_ONLY_SNIPPET = `(function(){
  ${PRELUDE}
  var x = new XMLHttpRequest();
  x.open('GET', '/api/item', false);
  x.send(null);
  must(x.status === 200, 'a project with no doc/items.md answered ' + x.status + ' for /api/item');
  must(JSON.parse(x.responseText).items.length === 0, 'the empty store answered with items');

  var badge = document.getElementById('attention-badge');
  must(attentionError === '', 'a missing item store was reported as a failure: ' + attentionError);
  must(getComputedStyle(badge).display === 'none', 'a project with no items drew something on the nav');
  must(badge.hidden === true, 'the nothing state is out of sight but still in the accessibility tree');
  must(badge.classList.contains('unknown') === false, 'an empty store was drawn as one the board could not read');
  must(badge.textContent === '', 'the nothing state drew a character');
  must(document.getElementById('open-items').getAttribute('aria-label') === 'Attention',
    'the tab announced something to a person with no item store');
  // The runner reports a snippet that changes nothing as a failure, and every
  // check above is a read. The round trip is the mutation, and it leaves the
  // person where they started.
  document.getElementById('open-items').click();
  document.getElementById('open-board').click();
})()`;

describe('the nav says what it knows about the item store (T-0526, in a browser)', () => {
  it('a failed read draws a mark that is neither the count nor nothing at all', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip('no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser())');
      return;
    }
    const root = makeRoot();
    const backlog = path.join(root, 'doc', 'backlog.md');
    acceptItem(backlog, buildFullEnvelopeItem());
    acceptItem(backlog, {
      schema_version: SCHEMA_VERSION,
      producer: 'a-second-producer',
      item_id: 'second',
      statement: 'a second thing needs a person',
      context: { kind: 'attention-item', category: 'needs-decision' },
    });
    await drive(shot, browser, root, NAV_UNKNOWN_SNIPPET, 'nav-unknown');
  });

  it('a project with no doc/items.md at all draws no mark and no count (gate U2)', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip('no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser())');
      return;
    }
    const root = makeBusyRoot(6);
    assert.ok(!fs.existsSync(path.join(root, 'doc', 'items.md')), 'the U2 project must have no item store at all');
    await drive(shot, browser, root, NAV_KANBAN_ONLY_SNIPPET, 'nav-kanban-only');
  });
});

/**
 * T-0531: the evidence entry's class MEANING, in a browser rather than in a
 * string.
 *
 * WHY THIS CANNOT BE LEFT TO THE FAKE DOM. The fake DOM has no styles, so it
 * cannot tell the fix from its two convincing counterfeits. `display: none` and
 * `visibility: hidden` both look exactly like "off the screen" in the markup and
 * both take the text OUT of the accessibility tree — which puts the meaning
 * back out of reach of the reader the card exists for, while every string
 * assertion in tests/attention-view.test.js stays green. The same file cannot
 * say whether the off-screen text costs the row a millimetre of layout either.
 *
 * WHY DRAWN TEXT AND NOT `aria-label`, measured in Chrome's accessibility tree
 * (CDP `Accessibility.getFullAXTree`) while this card was written, and recorded
 * here because the measurement is the reason the two chips differ:
 *
 *   <button><span aria-label="Observed 3. HINT">Observed3</span></button>
 *     -> button name="Observed 3. HINT" via contents
 *   <li><span aria-label="Observed. HINT">Observed</span> commit</li>
 *     -> generic name="Observed. HINT" via aria-label, StaticText "Observed"
 *        still underneath it
 *
 * The card's chip (T-0520) works because a <button>'s name is computed FROM ITS
 * CONTENTS and that computation consumes a descendant's `aria-label`. The
 * evidence chip has no such container: standing alone it is `role="generic"`,
 * where ARIA prohibits `aria-label`, and the word stays in the tree beside a
 * name on a container nothing announces. Drawn text needs no such conditions.
 */
const EVIDENCE_MEANING_SNIPPET = `(function(){
  ${PRELUDE}
  function must531(cond, msg){ if(!cond) throw new Error('T-0531: FAILED - ' + msg); }
  draw();

  var entryCounts = [], foldCounts = [];
  for (var d = 0; d < 2; d++) {
    var overlay = openAttentionDetail(d);
    must531(overlay, 'detail ' + d + ' did not open');
    var panel = overlay.querySelector('.panel');

    // The C-06 repair still holds: every fold is a tab stop of its own, so a
    // keyboard reaches the last one as well as the first. Asked of the PAGE's
    // own focus list (focusablesIn / FOCUSABLE_SEL), not of a selector this
    // file keeps, because the trap is what a keyboard actually meets.
    var trapList = focusablesIn(panel);
    var folds = panel.querySelectorAll('details');
    foldCounts.push(folds.length);
    var evidence = null;
    for (var f = 0; f < folds.length; f++) {
      var sum = folds[f].querySelector('summary');
      must531(sum, 'a fold of detail ' + d + ' has no summary at all');
      must531(trapList.indexOf(sum) !== -1,
        'the trap does not know about the "' + sum.textContent.trim() + '" fold, so a Tab from it starts over');
      if (folds[f].querySelector('.item-evidence-list')) evidence = folds[f];
    }
    must531(evidence, 'detail ' + d + ' draws no evidence list');
    // \`open\` and the layout that follows it are synchronous; the \`toggle\`
    // event is not, and nothing here waits for one.
    evidence.open = true;

    var list = evidence.querySelector('.item-evidence-list');
    var entries = list.querySelectorAll('.item-evidence-entry');
    must531(entries.length > 0, 'the evidence fold of detail ' + d + ' holds no entries');
    entryCounts.push(entries.length);

    // NO FOCUS STOP PER ENTRY. Five entries times a stop each would undo the
    // C-06 repair from the other side, by making Evidence expensive to tab
    // past on the way to the decision controls.
    var inList = focusablesIn(list);
    must531(inList.length === 0,
      'the evidence list grew ' + inList.length + ' tab stops for ' + entries.length + ' entries');
    // Not vacuous: the panel around it has plenty, by the same instrument.
    must531(trapList.length >= 5,
      'the panel holds ' + trapList.length + ' focus stops, so counting the list\\'s proves nothing');

    for (var e = 0; e < entries.length; e++) {
      var entry = entries[e];
      var chip = entry.querySelector('.trust-flag');
      var vh = entry.querySelector('.visually-hidden');
      var where = 'entry ' + e + ' of detail ' + d;
      must531(chip, where + ' has no class chip');
      must531(vh, where + ' carries its class meaning nowhere but in title=');
      var hint = chip.getAttribute('title');
      must531(hint && hint.trim(), where + ' lost its title, which a pointer still uses');

      // 1. STILL IN THE ACCESSIBILITY TREE. Each of these leaves the screen
      //    identical and takes the text out of the tree.
      var cs = getComputedStyle(vh);
      must531(cs.display !== 'none', where + ': the meaning is display:none — out of the tree, not out of sight');
      must531(cs.visibility === 'visible', where + ': the meaning is visibility:' + cs.visibility);
      must531(cs.contentVisibility !== 'hidden', where + ': the meaning is content-visibility:hidden');
      // BARE, deliberately, and this is the one call site where the strict form
      // would be asking the WRONG question. \`.visually-hidden\` is off the screen
      // ON PURPOSE — a 1px box under clip-path: inset(50%) — and the claim being
      // made about it is that it is still RENDERED, and so still in the
      // accessibility tree, rather than that a sighted person can see it. The
      // three ways it could leave the tree are named one at a time on the lines
      // above; this is the engine's own answer to the same question. Two lines
      // below, the box is required to be at most 2x2, which is the assertion
      // that it is NOT visible in the other sense.
      must531(vh.checkVisibility(), where + ': the meaning is not rendered at all');
      must531(!hiddenSomewhere(vh), where + ': the meaning sits under a \`hidden\` ancestor');
      for (var up = vh; up; up = up.parentElement) {
        must531(up.getAttribute('aria-hidden') !== 'true', where + ': the meaning is under aria-hidden="true"');
      }
      must531(vh.textContent.indexOf(hint) !== -1,
        where + ': the off-screen text is not this class\\'s hint: ' + vh.textContent);

      // 2. OFF THE SCREEN, and costing the row nothing — measured by taking it
      //    out and putting it back, not inferred from the rule that hides it.
      var word = chip.textContent.trim();
      must531(word.length > 0, where + ': the chip carries a colour and no word (D.13)');
      must531(word.indexOf(hint) === -1, where + ': the whole hint is drawn on screen, on every entry');
      var box = vh.getBoundingClientRect();
      must531(box.width <= 2 && box.height <= 2,
        where + ': the off-screen text takes ' + px(box.width) + 'x' + px(box.height) + ' on screen');
      var before = entry.getBoundingClientRect();
      var parent = vh.parentElement, next = vh.nextSibling;
      parent.removeChild(vh);
      var without = entry.getBoundingClientRect();
      parent.insertBefore(vh, next);
      must531(Math.abs(without.height - before.height) < 0.5 && Math.abs(without.width - before.width) < 0.5,
        where + ': taking the off-screen text out changed the row, ' + px(before.width) + 'x' + px(before.height) +
          ' -> ' + px(without.width) + 'x' + px(without.height));
    }
    if (d === 0) closeTop();
  }

  must531(Math.max(foldCounts[0], foldCounts[1]) === 5,
    'no detail drew the five folds D.9 asks for: ' + foldCounts.join(', '));
  must531(entryCounts[0] !== entryCounts[1],
    'both fixtures drew the same number of evidence entries (' + entryCounts.join(', ') +
      '), so the per-entry checks all ran against one length');
})()`;

describe('the evidence list says what each class means, off the screen and in the tree (T-0531)', () => {
  it('every entry carries its class hint as rendered text that costs the row nothing', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip(
        'no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser()); ' +
          'the fake-DOM proofs in tests/attention-view.test.js still ran, but this one — ' +
          'the only check that the class meaning is off the SCREEN and not out of the ' +
          'accessibility tree — did not'
      );
      return;
    }
    const root = makeRoot();
    const backlog = path.join(root, 'doc', 'backlog.md');
    // Both fixtures and no decision on either: three evidence entries against
    // five, with the same controls in both panels.
    acceptItem(backlog, buildFullEnvelopeItem());
    acceptItem(backlog, buildSparseEnvelopeItem());
    await drive(shot, browser, root, EVIDENCE_MEANING_SNIPPET, 'evidence-meaning');
  });
});

// T-0130: proved against the mistake it guards, not only against correct code.
// The `[hidden] { display: none !important; }` rule was removed from
// ui/index.html by hand and this test failed with
// "attention-browser: FAILED - the task board is still displayed under the
// attention view (display: grid)" — the exact defect a screenshot had shown
// minutes earlier. The rule was put straight back; the removal is not part of
// any commit.

// T-0130 again, for T-0514: each of the checks above was made to fail against
// the defect it guards, by breaking ui/index.html by hand and running it. None
// of those breakages is part of any commit.
//
//   the control group hidden        removing the `hidden` line from showView()
//                                   failed with "#new-task is still displayed
//                                   over the attention view (display: flex)" —
//                                   defect 11 of the track, put back and caught.
//   the S1 board                    the same removal failed the empty-inbox run
//                                   with "a task control followed the person
//                                   into an empty inbox".
//   the count absent when zero      making paintViewSwitch() always show the
//                                   badge failed with "an empty inbox still put
//                                   a count on the nav".
//   the count present when not      making attentionNeedsDecisionCount() return
//                                   0 failed with "the needs-decision count is
//                                   not shown while one item needs a decision".
//   the filters survive             adding `searchQuery = ''` to showView()
//                                   failed with "the search text was lost".
//   the scroll offsets              removing the restore failed with "the inbox
//                                   came back scrolled to 0 instead of 80".
//   the label filter, both ways     #label-filter is the one control in the
//                                   group with a rule of its own — nothing at
//                                   all while no task carries a label — so it
//                                   is hidden by that rule and not by the loop.
//                                   Setting `.hidden = onAttention` on it
//                                   instead failed the no-labels round trip in
//                                   tests/attention-view.test.js with "the round
//                                   trip gave the board a label filter it never
//                                   had"; dropping the view from that rule
//                                   failed the run above with "#label-filter is
//                                   still displayed over the attention view
//                                   (display: block)".

// T-0130 once more, for T-0518. Each check in DETAIL_SNIPPET was made to fail
// against the defect it guards, by breaking ui/index.html by hand and running
// this file. None of those breakages is part of any commit.
//
//   above the fold          putting the evidence section and the whole
//                           `context` back in front of the decision — defect 7
//                           exactly — failed with "the decision controls are
//                           below the fold: control 0 ends at 1668, the panel
//                           is visible to 732 (the sections above it are too
//                           tall)".
//   the folds are closed    adding `open` to the <details> attentionFoldHtml()
//                           builds failed with "the 'Evidence' section is open
//                           on first draw".
//   the hostile actor       dropping esc() from decisionActorHtml() failed with
//                           "a hostile actor became an element", and the same
//                           removal failed the always-on scan in
//                           tests/ui-xss.test.js. The element checks are first
//                           in the snippet for that run's sake: unescaped, the
//                           string stops being text, so a text check reports
//                           "it was not drawn" rather than the injection.

// T-0130 once more, for the keyboard, the screen-reader and the nav checks
// T-0520 added. Every breakage below was applied to ui/index.html by hand, run
// against this file, and reverted; none is part of any commit.
//
//   the region's name       nameAttentionRegion() emptied failed "the attention
//                           region carries no accessible name".
//   the folded heading      the <h3> taken back out of the folded group's
//                           <summary> failed "the INFORMATIONAL group has no
//                           heading".
//   the card's focus ring   the box-shadow removed — leaving `outline: none`
//                           and the hover border, which is what stood here —
//                           failed "a <BUTTON class="attention-card"> shows
//                           nothing when it is focused".
//   the hidden surface      `[hidden] { display: none !important }` weakened to
//                           `display: none` failed "the task board still
//                           occupies a box", the T-0510 defect again.
//   the trap and the folds  `summary` taken back out of FOCUSABLE_SEL failed
//                           "the trap does not know about the "Evidence" fold,
//                           so a Tab from it starts over" — the defect this
//                           card found rather than introduced.
//   an unnamed control      `for="attention-actor"` removed from the actor
//                           field's label failed "a <INPUT class=""> in the
//                           detail has no name", which is what the enumeration
//                           is for.
//   the nav's third state   `unknown = false` failed "the failed state carries
//                           no class of its own"; `unknown = true` failed the
//                           U2 run with "a project with no items drew something
//                           on the nav". Both directions, because a marker that
//                           never fires and one that always fires are two
//                           different ways to lose this.
//   the keyboard order      the diagnostic toggle moved back to the first
//                           reading position — the T-0517 defect — failed "the
//                           keyboard reaches the diagnostic toggle before
//                           something else".
//   the width self-check    the narrow run pointed at a 1440px window failed
//                           "this run measured a 600px-or-narrower viewport at
//                           innerWidth 1422" — the check that keeps the three
//                           widths from silently being one.
//
// One measurement about this file's own instrument, which cost a passing check
// that asserted nothing: the capture runner reports only a SYNCHRONOUS throw.
// The nav snippet first made its assertions inside a setTimeout poll, waiting
// for a rejected fetch to land, and passed against a build with the whole
// three-state repair removed. It drives the failure synchronously now — a fetch
// that throws reaches the same catch a rejected one does, before
// loadAttention() returns — and the same breakage turns it red.

// T-0130 for the check T-0531 added. Eight breakages, applied to ui/index.html
// by hand, each run against this file and reverted; none is part of any commit.
// The three that matter are the three the fake DOM cannot see at all:
//
//   `.visually-hidden` as `display: none`      "the meaning is display:none —
//                                              out of the tree, not out of
//                                              sight"
//   `.visually-hidden` as `visibility: hidden` "the meaning is
//                                              visibility:hidden"
//   the rule left in flow, clipping alone      "the off-screen text takes
//                                              379x18 on screen"
//
// All three left every one of the seven fake-DOM checks in
// tests/attention-view.test.js green. They are the fix's convincing
// counterfeits: identical markup, identical screen, and the meaning back out of
// reach of the reader the card exists for.
//
// The other five: the off-screen span removed entirely — "entry 0 of detail 0
// carries its class meaning nowhere but in title="; the class hint swapped for
// the provenance paragraph — "the off-screen text is not this class's hint";
// `tabindex="0"` on the chip — "the evidence list grew 3 tab stops for 3
// entries"; the class word dropped — "the chip carries a colour and no word
// (D.13)". Dropping the ja dictionary entry is invisible here and red in the
// other file, which is the right division.
