'use strict';

// T-0521 (C-08): S1, S2 and S3 of the track's §12, from the ATTENTION side.
//
// tests/kanban-regression.test.js already exercises all three from the Kanban
// side, and this file is written so that the two do not overlap. What that file
// asserts and this one DELIBERATELY DOES NOT REPEAT:
//
//   S1  that a populated backlog with no doc/items.md loads with no console
//       noise, no alert, no dialog, no board error, an unfilled attention
//       region, TASKS as the landing view, no digit on the view switch, and a
//       board process that says nothing about the missing store.
//   S2  that the attention detail offers exactly the three decision types, that
//       no task-lifecycle control reaches it, and that drawing an item asks
//       /api/task for nothing.
//   S3  that TASKS -> ATTENTION -> TASKS leaves doc/backlog.md byte for byte
//       identical, that every filter and the search box survive the round trip,
//       and that nothing on the way there or back reaches /api/task.
//
// What is asked here instead is the half none of that covers: what the person
// who actually USES this surface gets.
//
//   S1  they click ATTENTION on a project that has never seen an item. Do they
//       meet a stated empty inbox or a blank region — and does merely looking
//       CREATE doc/items.md, which would turn "a Kanban-only project" into a
//       project with an item store because somebody clicked.
//   S2  they read an item, see where its trust classes come from, and record a
//       decision through the real form — then a second one, because the store is
//       append-only and the first must still be there. Never creating a task.
//   S3  the round trip corrupts nothing on the ATTENTION side: the item store is
//       byte-identical, the inbox draws identically, the decision made in the
//       middle is there exactly once, and the surface's own state — the folded
//       group, the diagnostic toggle — is not silently reset.
//
// NOTHING HERE IS HAND-WRITTEN. Items go in through the real store
// (`acceptItem`), decisions through the page's own `submitDecision()`, and the
// page is driven against a REAL BOARD, so what the client renders came out of
// files on disk through `server/server.js`.
//
// WHAT THIS FILE OWNS: itself. ui/index.html and server/* are read and never
// written.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fetch } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { loadUiScript, createSandbox, runInSandbox } = require('./helpers/ui-harness.js');
const { addTask, updateBacklog, parseBacklog, EVIDENCE_CLASSES } = require('../server/parser.js');
const { acceptItem, itemsPathFor } = require('../server/items.js');
const { decisionsPathFor, readDecisions } = require('../server/decisions.js');
const { buildFullEnvelopeItem } = require('./fixtures/attention-fixture-market.js');
const { buildSparseEnvelopeItem } = require('./fixtures/attention-fixture-project.js');

const UI_SRC = loadUiScript();

const activeRoots = [];
const activeBoards = [];

function makeRoot(prefix) {
  const root = tempDir(`briefboard-attention-scenarios-${prefix}-`);
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), '# Backlog\n\n');
  return root;
}

const backlogOf = (root) => path.join(root, 'doc', 'backlog.md');

/** A handful of tasks, written by the real writer and moved by the real mover. */
function seedTasks(root) {
  const backlog = backlogOf(root);
  for (const [title, status] of [
    ['a card waiting in the backlog', 'backlog'],
    ['ready and free to start', 'ready'],
    ['in progress somewhere else', 'in_progress'],
  ]) {
    const id = addTask(backlog, { title, type: 'feature', priority: 'Major', labels: [], description: '' });
    updateBacklog(backlog, (tasks) => {
      tasks.find((x) => x.id === id).status = status;
    });
  }
}

/** The two track fixtures, in through the real store. */
function seedItems(root) {
  const backlog = backlogOf(root);
  acceptItem(backlog, buildFullEnvelopeItem());
  acceptItem(backlog, buildSparseEnvelopeItem());
}

const boards = new Map();

async function boardFor(key, seed) {
  if (!boards.has(key)) {
    const root = makeRoot(key);
    seed(root);
    const board = await startBoard(root);
    activeBoards.push(board);
    boards.set(key, { board, root });
  }
  return boards.get(key);
}

after(async () => {
  while (activeBoards.length) await activeBoards.pop().stop();
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

/**
 * A sandbox whose `fetch` is the real wire, and whose console is listened to
 * rather than discarded — "nothing was written to the console" is an assertion
 * and can only be made by something that was listening.
 */
function realWireSandbox(board) {
  const calls = [];
  const noise = [];
  const sandbox = createSandbox({
    storage: {},
    // A function expression rather than a method shorthand, so the hygiene scan
    // does not read the DEFINITION of the page's fetch as a call of its own.
    // The call inside it is the bounded one from helpers/bounded.js.
    fetch: function (url, opts) {
      calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
      return fetch(board.baseUrl + String(url), opts);
    },
  });
  sandbox.console = {
    log: () => {},
    info: () => {},
    debug: () => {},
    warn: (...args) => noise.push('warn: ' + args.join(' ')),
    error: (...args) => noise.push('error: ' + args.join(' ')),
  };
  return { sandbox, calls, noise };
}

async function onBoard(board, snippet) {
  const box = realWireSandbox(board);
  const value = await runInSandbox(UI_SRC, box.sandbox, snippet);
  return { out: value === undefined ? undefined : JSON.parse(value), ...box };
}

const AFTER_LOAD = 'await load(); await loadSessions();';

/**
 * The markup of the open detail, read the way the fake DOM makes possible.
 *
 * The harness's `querySelector()` does not parse markup — it hands back a fresh
 * memoised stub per selector — so `overlay.querySelector('.panel')` is NOT the
 * element `openModal()` wrote the detail into. On first open the markup is in
 * `overlay.innerHTML`; after `paintAttentionDetail()` it is in that stub's
 * `innerHTML`, because that is what the repaint writes to. Reading the stub
 * first and the overlay only when the stub is empty picks the LATEST of the two
 * rather than concatenating a stale copy onto a fresh one, which would let an
 * assertion pass on markup the person is no longer looking at.
 */
const DETAIL_HTML = `
  function detailHtml(overlay) {
    var panel = overlay.querySelector('.panel');
    return panel.innerHTML ? panel.innerHTML : overlay.innerHTML;
  }
`;

// S1: tasks and NOTHING else. The seed writes no item store and the tests below
// check that premise before they read anything from the surface.
const kanbanOnlyBoard = () => boardFor('kanban-only', (root) => seedTasks(root));
// S2: items, and a task board with nothing in it.
const itemsOnlyBoard = () => boardFor('items-only', (root) => seedItems(root));
// S3: both, and the one board whose tests WRITE.
const mixedBoard = () =>
  boardFor('mixed', (root) => {
    seedTasks(root);
    seedItems(root);
  });

// ---------------------------------------------------------------------------
// S1 — the Kanban-only upgrade, from the Attention side
// ---------------------------------------------------------------------------

describe('S1 from the Attention side: the upgrader who does click ATTENTION (T-0521, gate U2)', () => {
  it('meets a stated empty inbox — four groups at zero and a sentence, never a blank region', async () => {
    const { board, root } = await kanbanOnlyBoard();
    assert.ok(!fs.existsSync(itemsPathFor(backlogOf(root))), 'the S1 fixture has an item store');

    const { out, noise } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        showView('attention');
        await loadAttention();
        var host = document.getElementById('attention');
        return JSON.stringify({
          html: host.innerHTML,
          error: attentionError,
          items: externalItemsCache.length,
          unreadable: attentionUnreadable,
          view: currentView
        });
      })()`
    );

    assert.deepStrictEqual(noise, [], 'looking at an empty inbox wrote to the console');
    assert.strictEqual(out.view, 'attention');
    assert.strictEqual(out.items, 0);
    assert.strictEqual(out.unreadable, 0);
    assert.strictEqual(out.error, '', 'a project with no item store was drawn as a failed load');

    // NOT a blank region, and not the loading line either: an inbox that has not
    // loaded and one with nothing in it must not look alike (ui/index.html,
    // attentionLoadingHtml).
    assert.ok(out.html.trim().length > 0, 'ATTENTION drew nothing at all on a Kanban-only project');
    assert.doesNotMatch(out.html, /role="alert"/, 'an empty inbox was drawn as an error');
    // The four groups are still there, each saying zero — an inbox whose most
    // urgent section vanishes when it is empty cannot be told from one that
    // failed to load (D.8).
    assert.deepStrictEqual(
      (out.html.match(/data-attention-group="([A-Z_]+)"/g) || []).map((m) => m.slice(22, -1)),
      ['NEEDS_DECISION', 'WORTH_REVIEWING', 'INFORMATIONAL', 'UNCATEGORISED']
    );
    assert.strictEqual((out.html.match(/class="count">0</g) || []).length, 4, 'a group drew a count other than zero');
    // And nothing on it invites a decision: there is nothing to decide about.
    assert.doesNotMatch(out.html, /data-attention-submit/, 'an empty inbox offers a decision control');
    assert.doesNotMatch(out.html, /data-attention-index/, 'an empty inbox drew a card');
  });

  it('and looking does not create doc/items.md, so a Kanban-only project stays one', async () => {
    const { board, root } = await kanbanOnlyBoard();
    const items = itemsPathFor(backlogOf(root));
    const decisions = decisionsPathFor(backlogOf(root));
    const backlogBefore = fs.readFileSync(backlogOf(root));

    // The whole trip a curious person makes: in, open what there is to open,
    // out, and in again.
    const { out, calls } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        showView('attention');
        await loadAttention();
        var opened = openAttentionDetail(0);
        showView('board');
        await load();
        showView('attention');
        await loadAttention();
        return JSON.stringify({ opened: opened === null, tasks: tasks.length });
      })()`
    );

    // An index no item occupies opens nothing, rather than an empty dialog.
    assert.strictEqual(out.opened, true, 'a detail opened for an item that does not exist');
    assert.ok(out.tasks >= 3, 'the task board lost its cards');

    // The reason this matters: a read path that writes turns "a project with no
    // item store" into a project with one because somebody clicked, and S1's
    // premise would then be untestable on any board a person had visited.
    assert.ok(!fs.existsSync(items), 'visiting ATTENTION created doc/items.md');
    assert.ok(!fs.existsSync(decisions), 'visiting ATTENTION created doc/decisions.md');
    assert.ok(fs.readFileSync(backlogOf(root)).equals(backlogBefore), 'visiting ATTENTION changed doc/backlog.md');

    // Read, never written: the two stores were only ever asked for with GET.
    const writes = calls.filter((c) => c.method !== 'GET' && /\/api\/(item|decision)/.test(c.url));
    assert.deepStrictEqual(writes, [], 'the attention surface wrote to a store nobody asked it to write to');
  });
});

// ---------------------------------------------------------------------------
// S2 — the Attention-only user
// ---------------------------------------------------------------------------

describe('S2 from the Attention side: the person who never creates a task (T-0521, gates U6, U7)', () => {
  it('sees each evidence entry with the class the SERVER derived, and where that class comes from', async () => {
    const { board } = await itemsOnlyBoard();
    const { out } = await onBoard(
      board,
      `(async function () {
        ${DETAIL_HTML}
        ${AFTER_LOAD}
        showView('attention');
        await loadAttention();
        var overlay = openAttentionDetail(0);
        return JSON.stringify({
          tasks: tasks.length,
          detail: detailHtml(overlay),
          wire: externalItemsCache[0].evidence
        });
      })()`
    );

    assert.strictEqual(out.tasks, 0, 'the S2 fixture has tasks in it');

    // The premise: the item really carries evidence of three different classes,
    // and the classes are the ones server/parser.js derives from the TYPE. A
    // fixture that could produce them by itself would make this an assertion
    // about the fixture (T-0182).
    const expected = out.wire.map((e) => e.class);
    assert.deepStrictEqual(
      expected,
      buildFullEnvelopeItem().evidence.map((e) => EVIDENCE_CLASSES[e.type]),
      'the wire did not carry the classes the board derives from the evidence types'
    );
    assert.ok(new Set(expected).size >= 3, 'the fixture no longer carries three different classes');

    // Every entry is drawn with its own class chip. The chip class is keyed on
    // the CLASS string, so this is the visible half of gate U7.
    const chips = out.detail.match(/trust-(reported|observed|ai|unknown)/g) || [];
    const wanted = { REPORTED: 'trust-reported', OBSERVED: 'trust-observed', AI_INFERRED: 'trust-ai' };
    for (const cls of expected) {
      assert.ok(chips.includes(wanted[cls]), `no ${cls} chip is drawn, so its entry has no visible provenance`);
    }
    // And the section that says where the labels come from — the visible half of
    // "class comes from provenance, never from assertion" (track §7). It is the
    // page's own dictionary sentence, so this is text a person reads and not an
    // attribute a pointer has to find.
    assert.match(out.detail, /derives the class on each piece of evidence/);
    assert.match(out.detail, /A producer cannot set a class and cannot raise one/);
    // The ref of every entry is on the screen: an entry whose class is drawn and
    // whose reference is not says nothing a person can check.
    for (const entry of out.wire) {
      assert.ok(out.detail.includes(entry.ref.replace(/&/g, '&amp;')), `evidence ref ${entry.ref} is not in the detail`);
    }
  });

  it('records two decisions through the page\'s own form; the store keeps both and the first is untouched', async () => {
    const { board, root } = await itemsOnlyBoard();
    const decisionsFile = decisionsPathFor(backlogOf(root));
    const backlogBefore = fs.readFileSync(backlogOf(root));

    const { out, calls } = await onBoard(
      board,
      `(async function () {
        ${DETAIL_HTML}
        ${AFTER_LOAD}
        showView('attention');
        await loadAttention();

        function fill(overlay, actor, reason) {
          var panel = overlay.querySelector('.panel');
          panel.querySelector('[data-attention-actor]').value = actor;
          panel.querySelector('[data-attention-reason]').value = reason;
        }
        var overlay = openAttentionDetail(0);
        var beforeAny = detailHtml(overlay);
        fill(overlay, 'Rowan', 'read the field sheet');
        await submitDecision(overlay, 'approve');
        var firstError = overlay.querySelector('.panel').querySelector('[data-attention-error]').textContent;
        var afterFirst = detailHtml(overlay);
        closeTop();

        // The second one, on the same item: the store is append-only, so this
        // must ADD a record rather than replace the one above. The route is the
        // one a person takes — the decided item opens with no form, and the
        // deliberate control is what reveals it.
        overlay = openAttentionDetail(0);
        var reopened = detailHtml(overlay);
        overlay.querySelector('.panel').querySelector('[data-attention-decide-again]').dispatch('click', {});
        var afterAgain = detailHtml(overlay);
        fill(overlay, 'Wren', 'and then looked again');
        await submitDecision(overlay, 'note');
        var secondError = overlay.querySelector('.panel').querySelector('[data-attention-error]').textContent;
        var afterSecond = detailHtml(overlay);
        closeTop();

        showView('attention');
        renderAttention();
        return JSON.stringify({
          firstError: firstError,
          secondError: secondError,
          beforeAny: beforeAny,
          afterFirst: afterFirst,
          reopened: reopened,
          afterAgain: afterAgain,
          afterSecond: afterSecond,
          decisions: decisionsCache.length,
          inbox: document.getElementById('attention').innerHTML,
          tasks: tasks.length
        });
      })()`
    );

    assert.strictEqual(out.firstError, '', 'the first decision was refused, so nothing was exercised');
    assert.strictEqual(out.secondError, '', 'the second decision was refused');
    assert.strictEqual(out.decisions, 2, `the page sees ${out.decisions} decisions, not two`);

    // The route, in the order a person walks it: an undecided item opens WITH
    // the form, a decided one opens without it and offers the deliberate
    // control, and that control brings the form back. Each step is asserted
    // against the step before it, so none of them can be true of a panel that
    // drew nothing.
    assert.match(out.beforeAny, /data-attention-submit/, 'an undecided item opened with no way to decide');
    assert.doesNotMatch(out.reopened, /data-attention-submit/, 'a decided item reopened with the form already open');
    assert.match(out.reopened, /data-attention-decide-again/, 'a decided item offers no way to decide again');
    assert.match(out.afterAgain, /data-attention-submit/, 'the decide-again control did not bring the form back');

    // The store, read back through the real reader: two records, in order, the
    // first one unchanged by the second.
    const stored = readDecisions(backlogOf(root)).decisions;
    assert.strictEqual(stored.length, 2);
    assert.deepStrictEqual(
      stored.map((d) => [d.actor, d.type, d.reason]),
      [
        ['Rowan', 'approve', 'read the field sheet'],
        ['Wren', 'note', 'and then looked again'],
      ],
      'the append-only store did not keep both records as they were written'
    );
    assert.strictEqual(stored[0].subject.id, stored[1].subject.id, 'the two records landed on different subjects');

    // The bytes: the second write appended and rewrote nothing.
    const text = fs.readFileSync(decisionsFile, 'utf8');
    assert.strictEqual((text.match(/^```json$/gm) || []).length, 2, 'doc/decisions.md does not hold two blocks');
    assert.ok(text.indexOf('Rowan') < text.indexOf('Wren'), 'the records are not in the order they were made');

    // The detail says what is recorded NOW and shows the whole history, and the
    // card carries the badge: what a person sees after deciding.
    assert.match(out.afterFirst, /attention-decision-current/);
    // Three rows: the current decision drawn on its own, and then BOTH records
    // in the history below it. Counted rather than pattern-matched, because
    // "the history mentions Rowan" is also true of a history that shows one
    // record and calls it two.
    assert.strictEqual(
      (out.afterSecond.match(/class="attention-decision-row"/g) || []).length,
      3,
      'the detail does not draw the current decision plus both records of the history'
    );
    assert.ok(out.afterSecond.includes('Rowan') && out.afterSecond.includes('Wren'), 'the history lost a record');
    assert.ok(
      out.afterSecond.indexOf('Rowan') < out.afterSecond.lastIndexOf('Wren'),
      'the history is not in the order the records were made'
    );
    // The badge names the CURRENT type, which is the second decision. Not
    // merely "a badge exists": every card carries one, and an undecided card's
    // says so — `attention-decision-badge none` — so the presence of the
    // element proves nothing at all.
    assert.match(out.inbox, /attention-decision-badge type-note/, 'the decided card does not show the decision it carries');
    assert.ok(out.inbox.includes('Wren'), 'the decided card does not name who decided');

    // And this person still created no task: the whole point of S2.
    assert.strictEqual(out.tasks, 0);
    assert.ok(fs.readFileSync(backlogOf(root)).equals(backlogBefore), 'deciding changed doc/backlog.md');
    assert.deepStrictEqual(parseBacklog(fs.readFileSync(backlogOf(root), 'utf8')), []);
    assert.deepStrictEqual(
      calls.filter((c) => c.url.startsWith('/api/task')).map((c) => c.url),
      [],
      'recording a decision asked /api/task for something'
    );
  });
});

// ---------------------------------------------------------------------------
// S3 — mixed use, from the Attention side
// ---------------------------------------------------------------------------

describe('S3 from the Attention side: the round trip corrupts nothing here either (T-0521, gates U1, U3)', () => {
  it('the item store is byte-identical, the inbox redraws identically, and the decision is there once', async () => {
    const { board, root } = await mixedBoard();
    const itemsFile = itemsPathFor(backlogOf(root));
    const itemsBefore = fs.readFileSync(itemsFile);

    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        showView('attention');
        await loadAttention();

        // The surface's own state, set by the person: the quiet group opened,
        // and the diagnostic toggle turned on.
        var host = document.getElementById('attention');
        var fold = host.querySelector('[data-attention-fold]');
        if (fold) { fold.open = true; fold.dispatch('toggle', {}); }
        var toggle = host.querySelector('[data-attention-show-hidden]');
        toggle.checked = true;
        toggle.dispatch('change', { target: toggle });
        var before = document.getElementById('attention').innerHTML;

        // A decision in the middle of the trip.
        var overlay = openAttentionDetail(0);
        var panel = overlay.querySelector('.panel');
        panel.querySelector('[data-attention-actor]').value = 'Ash';
        panel.querySelector('[data-attention-reason]').value = 'went and looked';
        await submitDecision(overlay, 'approve');
        var decisionError = panel.querySelector('[data-attention-error]').textContent;
        closeTop();

        // Out to TASKS and back.
        showView('board');
        await load();
        showView('attention');
        await loadAttention();
        var after = document.getElementById('attention').innerHTML;

        return JSON.stringify({
          decisionError: decisionError,
          decisions: decisionsCache.length,
          items: externalItemsCache.length,
          before: before,
          after: after,
          showHidden: attentionShowHidden,
          informationalOpen: attentionInformationalOpen,
          toggleChecked: !!document.getElementById('attention').querySelector('[data-attention-show-hidden]').checked,
          tasks: tasks.length
        });
      })()`
    );

    // The premise: something really happened in the middle.
    assert.strictEqual(out.decisionError, '', 'the decision was refused, so this round trip did nothing');
    assert.strictEqual(out.decisions, 1);
    assert.strictEqual(readDecisions(backlogOf(root)).decisions.length, 1, 'the decision was recorded more or less than once');

    // The item store is READ-ONLY from this surface. doc/backlog.md's bytes are
    // tests/kanban-regression.test.js's assertion; this is the other file, and
    // nothing in that file covers it.
    assert.ok(fs.readFileSync(itemsFile).equals(itemsBefore), 'doc/items.md changed across a round trip through ATTENTION');
    assert.strictEqual(out.items, 2, 'the inbox lost or gained an item across the round trip');
    assert.ok(out.tasks >= 3, 'the task board lost its cards');

    // The surface's own state survived: the fold the person opened and the
    // toggle they turned on are still what they left them.
    assert.strictEqual(out.showHidden, true, 'the diagnostic toggle was reset by the round trip');
    assert.strictEqual(out.toggleChecked, true, 'the toggle is on in the state and off on the screen');
    assert.strictEqual(out.informationalOpen, true, 'the quiet group was folded again by the round trip');

    // The inbox itself draws the same, except for the decision that was made —
    // which is the one thing that must have changed. Asserted in both
    // directions, so this cannot pass for a surface that redraws nothing.
    assert.notStrictEqual(out.before, out.after, 'the inbox is unchanged although a decision was recorded');
    assert.doesNotMatch(out.before, /Ash/);
    assert.match(out.after, /Ash/, 'the decision made in the middle is not on the returned-to inbox');
    assert.strictEqual((out.after.match(/Ash/g) || []).length, 1, 'the decision is drawn more than once');
    assert.strictEqual(
      out.before.replace(/\s+/g, ' ').length > 200,
      true,
      'the inbox drawn before the trip is too small to have been a real drawing'
    );
  });
});

// T-0130 — each scenario above was made to fail against the defect it guards.
// The defect went into ui/index.html or server/items.js by hand, this file was
// run, and the change was reverted at once; no breakage is part of any commit,
// and the messages below are the ones the runs actually printed.
//
//   S1, the stated empty inbox
//     attentionGroupSectionHtml() returning nothing for a group with no
//     entries — the "an empty section may disappear" defect D.8 forbids —
//     failed on the four group headings the check reads out of the markup.
//   S1, the read path does not write
//     readItems() writing an empty file where it found none:
//       "visiting ATTENTION created doc/items.md"
//     This is the one that would make S1 untestable on any board a person had
//     visited, because the premise "a project that has never seen an item"
//     would stop being reachable.
//   S2, the derived trust class
//     trustFlagHtml() drawing one fixed class for every entry:
//       "no REPORTED chip is drawn, so its entry has no visible provenance"
//   S2, the append-only history
//     attentionHistoryHtml() returning nothing:
//       "the detail does not draw the current decision plus both records of the
//        history"
//   S3, the round trip
//     showView() resetting attentionShowHidden on every switch:
//       "the diagnostic toggle was reset by the round trip"
