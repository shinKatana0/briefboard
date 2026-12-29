'use strict';

// KANBAN_REGRESSION — the acceptance group that holds §5.3 of
// doc/track/ATTENTION-UX-V0_2.md true (T-0516, work package C-07).
//
// WHAT THIS FILE OWNS. The track's non-negotiable rule is that Attention is an
// ADDITIONAL first-class surface and Kanban stays a first-class product, with
// neither allowed to contaminate the other's semantics. Until this file that
// rule rested on the existing suite plus a reviewer's judgement — nothing in
// `tests/` could be run, quoted or falsified AS that rule. This is that group:
// one file, one name, so the track's final report can quote it as one thing.
//
// It owns the Kanban side of the boundary end to end: that the board still
// loads, draws its five columns and two strips, filters and searches the way
// `filteredTasks()` implements it, opens a task's detail, creates and edits a
// task through the API the page uses today, walks the start / run / review
// flows, and still draws the watchdog and status markers — and that none of
// that changes across a round trip through ATTENTION. It owns the two
// contamination directions as two separate assertions, and the three scenarios
// S1 / S2 / S3 of the track's §12.
//
// WHAT IT DELIBERATELY DOES NOT OWN. Nothing about how the Attention surface
// LOOKS — density, card order, trust cues, the detail's section order,
// responsive layout: those are C-03 to C-06 and are measured by their own
// cards. Nothing about the item contract (tests/item-contract.test.js), the
// decision store's own semantics (tests/decision-record.test.js), the escaping
// scan (tests/ui-xss.test.js), or the task CLI's own surface — that is already
// covered by tests/task-cli.test.js, tests/task-cli-status.test.js,
// tests/task-cli-label.test.js, tests/task-cli-depends.test.js,
// tests/task-cli-query.test.js, tests/task-cli-runnable.test.js,
// tests/task-cli-summary.test.js, tests/task-cli-dispatch.test.js and
// tests/task-cli-usage.test.js, and is NOT duplicated here. What this file adds
// about the CLI is the one question those files cannot ask: that a project
// carrying an item store still behaves for the CLI exactly as one without it.
//
// TWO ASSERTIONS HERE ARE EXPECTED RED ON DELIVERY, and must stay red rather
// than be weakened. `showView()` hides `#board` and the two strips and nothing
// else, so while ATTENTION is active the whole task-board filter bar stays on
// screen, focusable and in the accessibility tree — defect 11 of the track's §2,
// owned by T-0514. Each is named `[EXPECTED RED until T-0514]`. They assert the
// RULE, not today's behaviour, which is the whole reason this card is a wave-1
// root: a regression suite written after the change is a suite written against
// the change.
//
// NOTHING HERE IS HAND-WRITTEN. Task fixtures go in through the real writer
// (`addTask`/`updateBacklog`) and come back through the real parser; item
// fixtures go in through the real store (`acceptItem`); and the page is driven
// against a REAL BOARD — the sandbox's `fetch` forwards to a running
// `server/server.js`, so what the client renders is what the server answered
// from files on disk. A fixture that could produce the asserted value by itself
// would make these assertions statements about the fixture (T-0182).
// Run with: npm test

require('./helpers/env.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { fetch } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { runCli } = require('./helpers/task-cli.js');
const { loadHtml, loadUiScript, createSandbox, runInSandbox } = require('./helpers/ui-harness.js');
const { tagAttributes } = require('./helpers/markup.js');
const { addTask, updateBacklog, parseBacklog } = require('../server/parser.js');
const { acceptItem } = require('../server/items.js');
const { buildFullEnvelopeItem } = require('./fixtures/attention-fixture-market.js');
const { buildSparseEnvelopeItem } = require('./fixtures/attention-fixture-project.js');

const UI_SRC = loadUiScript();
const UI_HTML = loadHtml();
const SCREENSHOT_CLI = path.join(__dirname, '..', 'tools', 'screenshot.mjs');

// The name the track's report quotes. Written once so the outer describe and the
// group's own self-check cannot drift apart.
const GROUP = 'KANBAN_REGRESSION';

// The board's five active columns and two strips. Not derived from the page —
// that would make the assertion a restatement of whatever the page happens to
// do — but written out from agents/PROTOCOL.md §1, which is where the statuses
// are defined.
const ACTIVE_COLUMNS = ['backlog', 'open', 'ready', 'in_progress', 'review'];
const STRIPS = ['done', 'cancelled'];

// The controls that act on the TASK BOARD and on nothing else, decided in the
// track's §2 so no card has to guess. `#priority-filter` is here and is NOT in
// the track's id list: that list names "the four priority toggles" inside the
// `#type-filter` bullet, while the markup puts FIVE of them in a separate
// `#priority-filter` element. Filed as a finding rather than resolved here.
const TASK_ONLY_CONTROLS = [
  'new-task',
  'type-filter',
  'priority-filter',
  'blocked-filter',
  'label-filter',
  'search-filter',
  'export-excel',
];

// Board chrome that belongs to BOTH surfaces and must survive the switch — the
// other half of the same §2 decision, and the half that a fix hiding too much
// would break silently.
const SHARED_CHROME = ['project-name', 'open-items', 'lang-toggle', 'theme-toggle', 'exit-board', 'live'];

// ---------------------------------------------------------------------------
// fixtures: through the real writer, read back through the real parser
// ---------------------------------------------------------------------------

const activeRoots = [];
const activeBoards = [];

function makeRoot(prefix) {
  const root = tempDir(`briefboard-kanban-regression-${prefix}-`);
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), '# Backlog\n\n');
  return root;
}

const backlogOf = (root) => path.join(root, 'doc', 'backlog.md');

/**
 * A backlog covering every status, every marker the board can draw and the
 * shapes the filters have to tell apart. Each card is written by `addTask()` and
 * then moved by `updateBacklog()` — the same two functions the CLI and the
 * server use — so the file on disk is a file briefboard wrote.
 *
 * Returns the ids in creation order, because the ids are allocated by the writer
 * and not chosen here.
 */
function seedBoard(root) {
  const backlog = backlogOf(root);
  const made = [];
  const card = (title, over) => {
    const id = addTask(backlog, {
      title,
      type: over.type || 'feature',
      priority: over.priority || 'Medium',
      labels: over.labels || [],
      description: over.description || '',
    });
    // A brief with acceptance criteria is what raises the review-record marker:
    // the server counts criteria out of the linked brief and reports what the
    // description's review records cover. Written as a brief, not as a shape,
    // and read back by the server's own extractCriteria().
    if (over.brief) {
      fs.writeFileSync(
        path.join(root, 'doc', 'brief', `${id}-01-a-brief.md`),
        `# ${id}-01 · a brief\n\n## Acceptance criteria\n\n- [ ] the first thing works\n- [ ] the second thing works\n`
      );
    }
    updateBacklog(backlog, (tasks) => {
      const task = tasks.find((x) => x.id === id);
      task.status = over.status;
      if (over.status === 'done' || over.status === 'cancelled') task.closed = '2026-09-01 09:00:00';
      if (over.depends) task.depends = over.depends;
      if (over.reworked !== undefined) task.reworked = over.reworked;
      if (over.brief) task.briefs = [`${id}-01`];
    });
    made.push(id);
    return id;
  };

  card('a card waiting in the backlog', { status: 'backlog', priority: 'Minor', labels: ['ui'] });
  card('a bug that has been opened', { status: 'open', type: 'bug', priority: 'Critical', labels: ['ui', 'docs'] });
  const prerequisite = made[made.length - 1];
  card('ready and free to start', { status: 'ready', priority: 'Major', labels: ['docs'] });
  card('ready but waiting on a prerequisite', { status: 'ready', priority: 'Blocker', depends: [prerequisite] });
  card('in progress, and it asked a question', {
    status: 'in_progress',
    priority: 'Major',
    description: 'doing the work.\n\n### Session questions\n\n- which of the two wins?\n',
  });
  card('in its second round of review', {
    status: 'review',
    priority: 'Medium',
    reworked: 1,
    brief: true,
    description: 'ready to look at.\n\n### Review verdict\n\n- verdict: rework\n',
  });
  card('finished last week', { status: 'done', priority: 'Medium', labels: ['ui'] });
  card('abandoned on purpose', { status: 'cancelled', type: 'external', priority: 'Minor' });
  return made;
}

/** The seeded tasks, read back through the real parser. */
function seededTasks(root) {
  return parseBacklog(fs.readFileSync(backlogOf(root), 'utf8'));
}

/** The ids of the seeded tasks `keep` accepts, sorted — an expectation computed
 * from the file rather than from the client under test. */
function expectIds(root, keep) {
  return seededTasks(root).filter(keep).map((task) => task.id).sort();
}

/** Which seeded id sits in which status, read back through the real parser. */
function seededByStatus(root) {
  const byStatus = {};
  for (const task of parseBacklog(fs.readFileSync(backlogOf(root), 'utf8'))) {
    (byStatus[task.status] || (byStatus[task.status] = [])).push(task.id);
  }
  return byStatus;
}

/** The two track fixtures, in through the real store. */
function seedItems(root) {
  const backlog = backlogOf(root);
  acceptItem(backlog, buildFullEnvelopeItem());
  acceptItem(backlog, buildSparseEnvelopeItem());
}

// ---------------------------------------------------------------------------
// a real board, started once per scenario
// ---------------------------------------------------------------------------

const boards = new Map();

/**
 * The board for `key`, started on first use and stopped in this file's `after`.
 * `seed` prepares the root; it runs exactly once, before the server is spawned,
 * so what the board reads is what the fixture wrote.
 */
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

// Read-only: tasks in every status plus the two item fixtures.
const mixedBoard = () =>
  boardFor('mixed', (root) => {
    seedBoard(root);
    seedItems(root);
  });

// S1: a populated backlog and NO doc/items.md at all. The seed writes tasks and
// deliberately writes nothing else, and the assertion checks that.
const kanbanOnlyBoard = () => boardFor('kanban-only', (root) => seedBoard(root));

// S2: items, and a backlog with nothing in it.
const itemsOnlyBoard = () => boardFor('items-only', (root) => seedItems(root));

// The two boards whose tests WRITE. Kept apart from `mixed` so no test depends
// on running before another one's mutation.
const flowBoard = () => boardFor('flow', (root) => seedBoard(root));
const decideBoard = () =>
  boardFor('decide', (root) => {
    seedBoard(root);
    seedItems(root);
  });

after(async () => {
  while (activeBoards.length) await activeBoards.pop().stop();
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

// ---------------------------------------------------------------------------
// the page, driven against that real board
// ---------------------------------------------------------------------------

/**
 * A sandbox whose `fetch` is the REAL wire: every relative URL the page asks for
 * is forwarded to the running board, so what the client renders came out of
 * files on disk through `server/server.js`. Every call is recorded, which is how
 * "no request from the attention surface reaches /api/task" is asserted on what
 * was REQUESTED rather than on the absence of a string in the client's source —
 * a reading a later refactor would make vacuous.
 *
 * `console` is replaced rather than passed through: "the board loads with no
 * console error" is an assertion, and it can only be made by something that was
 * listening.
 */
function realWireSandbox(board, storage) {
  const calls = [];
  const noise = [];
  const sandbox = createSandbox({
    storage: storage || {},
    // A function expression, not a method shorthand, for the reason
    // tests/attention-view.test.js gives: the hygiene scan must not read the
    // DEFINITION of the page's `fetch` as a call of its own. The call inside it
    // is the bounded one from helpers/bounded.js.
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

/**
 * Run `snippet` in a page wired to `board`. The snippet is an expression; an
 * async one is awaited. Returns the parsed JSON the snippet produced plus the
 * recorded calls and console noise.
 */
async function onBoard(board, snippet, storage) {
  const box = realWireSandbox(board, storage);
  const value = await runInSandbox(UI_SRC, box.sandbox, snippet);
  return { out: value === undefined ? undefined : JSON.parse(value), ...box };
}

// Everything the page does at start-up, awaited rather than raced. `load()` and
// `loadSessions()` are the two calls its last lines make; awaiting them is what
// makes "the board has finished drawing" a fact rather than a number of ticks
// (which is also why no test here sleeps).
//
// The page's OWN start-up pair is already in flight when this runs, so there are
// two answers for each endpoint. Neither can spoil a measurement: `load()`
// discards an answer a later load has superseded — that is `loadSeq`, the
// client's own guard — and `loadSessions()` has nothing to discard because its
// two answers are the same bytes. Where a test then sets `sessionsById` or
// `watchdogById` by hand, it does so and reads the result without an `await`
// between, so no late continuation can interleave.
const AFTER_LOAD = `await load(); await loadSessions();`;

// The task board as data: what each column's head says, and which task ids sit
// in it, in the order they were drawn.
const BOARD_STATE = `
  function columnState() {
    var out = {};
    ${JSON.stringify(ACTIVE_COLUMNS)}.forEach(function (st) {
      out[st] = {
        head: columnHeads[st] ? columnHeads[st].innerHTML : null,
        ids: scrollContainers[st].children.map(function (c) { return c.dataset.id; })
      };
    });
    ${JSON.stringify(STRIPS)}.forEach(function (st) {
      out[st] = {
        head: stripSummaries[st] ? stripSummaries[st].innerHTML : null,
        ids: scrollContainers[st].children.map(function (c) { return c.dataset.id; })
      };
    });
    return out;
  }
  function cardHtml() {
    var all = [];
    Object.keys(scrollContainers).forEach(function (st) {
      scrollContainers[st].children.forEach(function (c) { all.push(c.innerHTML); });
    });
    return all;
  }
`;

// A click on one of the header's delegated control groups. The handler reads
// `e.target.closest('.tf-btn')`, so what is dispatched is an element the person
// would really have clicked — the button itself — and not a synthetic payload
// shaped to satisfy the handler.
const CLICK_HELPERS = `
  function clickIn(hostId, cls, data) {
    var btn = document.createElement('button');
    btn.className = cls;
    Object.keys(data).forEach(function (k) { btn.dataset[k] = data[k]; });
    document.getElementById(hostId).dispatch('click', { target: btn });
  }
  function typeInSearch(text) {
    document.getElementById('search-filter').dispatch('input', { target: { value: text } });
  }
  function pickLabel(name) {
    document.getElementById('label-filter-menu').dispatch('change', { target: { dataset: { labelPick: name } } });
  }
`;

// ---------------------------------------------------------------------------
// the markup's own ancestry, read out of the shipped file
// ---------------------------------------------------------------------------

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/**
 * For every element in `html` that carries an id, the ids of its ancestors,
 * outermost first.
 *
 * WHY A TEST NEEDS THIS AT ALL. "No task control is on the Attention surface" is
 * a statement about a control being unreachable, and a control is unreachable
 * either because it carries `hidden` itself or because a container above it
 * does. The fake DOM has no parent links — `getElementById` hands back detached
 * nodes — so without the real markup's ancestry a fake-DOM assertion could only
 * check the first of the two, and would go red after a fix that chose the
 * second. Read out of the shipped file, it stays true whichever the fix picks,
 * including a wrapper element that does not exist yet.
 */
function ancestorIds(html) {
  const body = html.slice(html.indexOf('<body>'));
  const out = new Map();
  const stack = [];
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>])*)(\/?)>/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    const closing = m[1];
    const tag = m[2].toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const idMatch = /\bid="([^"]*)"/.exec(m[3]);
    if (idMatch) out.set(idMatch[1], stack.map((e) => e.id).filter(Boolean));
    if (VOID_TAGS.has(tag) || m[4]) continue;
    stack.push({ tag, id: idMatch ? idMatch[1] : '' });
    // A <script> or <style> body is not markup; skipping it is what keeps a
    // `'</div>'` inside the client's own source out of the stack.
    if (tag === 'script' || tag === 'style') {
      const close = body.indexOf(`</${tag}>`, re.lastIndex);
      if (close !== -1) re.lastIndex = close;
    }
  }
  return out;
}

/** `id` and every ancestor of it, so "self or a container" is one lookup. */
function selfAndAncestors(html, id) {
  return [id].concat(ancestorIds(html).get(id) || []);
}

// ---------------------------------------------------------------------------

describe(`${GROUP}: the group itself`, () => {
  it('is one named group a report can quote, and the name is the one written here', () => {
    // Not decoration: the track's §12 and its final report quote this group by
    // name, and a group whose members are scattered through nine files cannot be
    // run, quoted or falsified as one. `--test-name-pattern KANBAN_REGRESSION`
    // selects exactly this file's tests because every describe opens with it.
    assert.strictEqual(GROUP, 'KANBAN_REGRESSION');
    const source = fs.readFileSync(__filename, 'utf8');
    const describes = source.match(/^describe\(/gm) || [];
    const grouped = source.match(/^describe\(`\$\{GROUP\}/gm) || [];
    assert.strictEqual(
      describes.length,
      grouped.length,
      'every top-level describe in this file must open with ${GROUP}, or the group cannot be selected by name'
    );
  });

  it('reads the shipped markup accurately enough for the containment checks', () => {
    // The ancestry reader is a guard's own instrument, so it is measured against
    // a shape whose answer is known before it is pointed at ui/index.html.
    const sample = ancestorIds(
      '<body><header id="h"><div id="g"><button id="b"></button><input id="i"><span id="j"></span></div></header>' +
        '<script>var s = "</div>";</script><div id="after"></div></body>'
    );
    assert.deepStrictEqual(sample.get('h'), []);
    assert.deepStrictEqual(sample.get('g'), ['h']);
    assert.deepStrictEqual(sample.get('b'), ['h', 'g']);
    assert.deepStrictEqual(sample.get('i'), ['h', 'g']);
    // The element AFTER the void one, which is where a void tag wrongly pushed
    // onto the stack actually shows up — `i`'s own ancestors are recorded before
    // the push and would look right either way.
    assert.deepStrictEqual(sample.get('j'), ['h', 'g'], 'a void element was pushed onto the stack');
    assert.deepStrictEqual(sample.get('after'), [], 'a quoted close tag inside <script> must not unbalance the stack');

    const real = ancestorIds(UI_HTML);
    assert.deepStrictEqual(real.get('label-filter-btn'), ['label-filter']);
    assert.deepStrictEqual(real.get('board'), []);
    for (const id of TASK_ONLY_CONTROLS.concat(SHARED_CHROME)) {
      assert.ok(real.has(id), `#${id} is not in ui/index.html any more; the track's §2 list moved`);
    }
  });
});

describe(`${GROUP}: initial load, columns and strips`, () => {
  it('a populated backlog draws with no page error and no console noise', async () => {
    const { board, root } = await mixedBoard();
    const seeded = seededByStatus(root);
    const { out, noise } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        ${BOARD_STATE}
        return JSON.stringify({
          view: currentView,
          boardHidden: document.getElementById('board').hidden === true,
          noteHidden: document.getElementById('board-note').hidden === true,
          noteHtml: document.getElementById('board-note').innerHTML,
          boardError: boardError,
          taskCount: tasks.length,
          columns: columnState()
        });
      })()`
    );

    assert.deepStrictEqual(noise, [], 'the page wrote to console while loading a healthy board');
    assert.strictEqual(out.boardError, null);
    assert.strictEqual(out.noteHidden, true, 'the board note is showing on a board with no error');
    assert.strictEqual(out.noteHtml, '');
    assert.strictEqual(out.boardHidden, false);
    assert.strictEqual(out.view, 'board', 'the board did not open on the task view (track D.2)');
    assert.strictEqual(out.taskCount, 8);

    // Every column and both strips exist and carry exactly the tasks the file
    // says they should — the ids come from the real parser reading the same
    // file, not from a list this test remembered writing.
    for (const status of ACTIVE_COLUMNS.concat(STRIPS)) {
      assert.ok(out.columns[status], `the ${status} column was not built`);
      assert.deepStrictEqual(
        out.columns[status].ids.slice().sort(),
        (seeded[status] || []).slice().sort(),
        `the ${status} column does not hold the tasks doc/backlog.md puts in it`
      );
      assert.match(
        out.columns[status].head,
        new RegExp(`>\\s*${out.columns[status].ids.length}\\s*<`),
        `the ${status} heading does not carry its own count`
      );
    }
  });

  it('the five columns are built in order, and the two strips beside them', async () => {
    const { board } = await mixedBoard();
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        return JSON.stringify({
          built: document.getElementById('board').children.map(function (col) {
            return col.children[1] ? col.children[1].dataset.status : null;
          }),
          strips: ${JSON.stringify(STRIPS)}.map(function (st) {
            var strip = document.getElementById('strip-' + st);
            return strip.children[1] ? strip.children[1].dataset.status : null;
          })
        });
      })()`
    );
    assert.deepStrictEqual(out.built, ACTIVE_COLUMNS);
    assert.deepStrictEqual(out.strips, STRIPS);
  });
});

describe(`${GROUP}: the filters and the search`, () => {
  // Each case drives the REAL control — the delegated click the header wires,
  // the popover's change event, the search box's `input` — and then reads both
  // `filteredTasks()` and the ids actually drawn into the columns. Reading only
  // the first would leave a render that ignores the filter green.
  async function filtered(steps) {
    const { board, root } = await mixedBoard();
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        ${BOARD_STATE}
        ${CLICK_HELPERS}
        ${steps}
        var drawn = [];
        var cols = columnState();
        Object.keys(cols).forEach(function (st) { drawn = drawn.concat(cols[st].ids); });
        return JSON.stringify({
          selected: filteredTasks().map(function (task) { return task.id; }).sort(),
          drawn: drawn.sort()
        });
      })()`
    );
    assert.deepStrictEqual(out.drawn, out.selected, 'the columns drew a different set from the one the filter selected');
    return { ids: out.selected, root };
  }

  it('the type chips select exactly one type at a time, and `all` restores everything', async () => {
    const bug = await filtered(`clickIn('type-filter', 'tf-btn', { type: 'bug' });`);
    assert.deepStrictEqual(bug.ids, expectIds(bug.root, (task) => task.type === 'bug'));
    assert.ok(bug.ids.length > 0 && bug.ids.length < 8, 'the bug chip selected everything or nothing');

    const external = await filtered(`clickIn('type-filter', 'tf-btn', { type: 'external' });`);
    assert.deepStrictEqual(external.ids, expectIds(external.root, (task) => task.type === 'external'));

    const all = await filtered(
      `clickIn('type-filter', 'tf-btn', { type: 'bug' }); clickIn('type-filter', 'tf-btn', { type: 'all' });`
    );
    assert.deepStrictEqual(all.ids, expectIds(all.root, () => true));
  });

  it('the priority toggles are multi-select, and each one toggles only its own', async () => {
    const major = await filtered(`clickIn('priority-filter', 'prio-toggle', { priority: 'Major' });`);
    assert.deepStrictEqual(major.ids, expectIds(major.root, (task) => task.priority === 'Major'));

    const both = await filtered(`
      clickIn('priority-filter', 'prio-toggle', { priority: 'Major' });
      clickIn('priority-filter', 'prio-toggle', { priority: 'Blocker' });
    `);
    assert.deepStrictEqual(
      both.ids,
      expectIds(both.root, (task) => task.priority === 'Major' || task.priority === 'Blocker'),
      'a second priority narrowed the selection instead of widening it'
    );

    const back = await filtered(`
      clickIn('priority-filter', 'prio-toggle', { priority: 'Major' });
      clickIn('priority-filter', 'prio-toggle', { priority: 'Blocker' });
      clickIn('priority-filter', 'prio-toggle', { priority: 'Major' });
    `);
    assert.deepStrictEqual(back.ids, expectIds(back.root, (task) => task.priority === 'Blocker'));
  });

  it('the blocked toggle selects the tasks the SERVER says have an unfinished prerequisite', async () => {
    const blocked = await filtered(`document.getElementById('blocked-filter').click();`);
    // `blockedBy` is the server's, computed by blockingDependencies() from the
    // depends line and the prerequisite's status; the expectation recomputes it
    // from the file rather than trusting the value the page was handed.
    const { root } = await mixedBoard();
    const byId = new Map(seededTasks(root).map((task) => [task.id, task]));
    assert.deepStrictEqual(
      blocked.ids,
      expectIds(root, (task) =>
        (task.depends || []).some((id) => {
          const dep = byId.get(id);
          return dep && dep.status !== 'done' && dep.status !== 'cancelled';
        })
      )
    );
    assert.ok(blocked.ids.length > 0, 'the fixture has no blocked task, so this assertion proves nothing');
  });

  it('the label filter is OR within itself', async () => {
    const one = await filtered(`pickLabel('ui');`);
    assert.deepStrictEqual(one.ids, expectIds(one.root, (task) => (task.labels || []).includes('ui')));

    const two = await filtered(`pickLabel('ui'); pickLabel('docs');`);
    assert.deepStrictEqual(
      two.ids,
      expectIds(two.root, (task) => (task.labels || []).some((l) => l === 'ui' || l === 'docs')),
      'ticking a second label narrowed instead of widening (T-0279: OR within the label filter)'
    );
    assert.ok(two.ids.length > one.ids.length, 'the second label added nothing, so OR was not exercised');
  });

  it('the search reads title, description, id and labels', async () => {
    const title = await filtered(`typeInSearch('prerequisite');`);
    assert.deepStrictEqual(title.ids, expectIds(title.root, (task) => task.title.includes('prerequisite')));

    const byId = await filtered(`typeInSearch('T-0006');`);
    assert.deepStrictEqual(byId.ids, ['T-0006']);

    const byLabel = await filtered(`typeInSearch('docs');`);
    assert.deepStrictEqual(
      byLabel.ids,
      expectIds(byLabel.root, (task) => (task.labels || []).includes('docs')),
      'a label is no longer searched like a title (T-0279)'
    );

    const byDescription = await filtered(`typeInSearch('which of the two wins');`);
    assert.deepStrictEqual(
      byDescription.ids,
      expectIds(byDescription.root, (task) => task.description.includes('which of the two wins'))
    );
  });

  it('the filters combine by AND, with the label filter ORing inside that AND', async () => {
    const combined = await filtered(`
      clickIn('type-filter', 'tf-btn', { type: 'feature' });
      clickIn('priority-filter', 'prio-toggle', { priority: 'Major' });
      typeInSearch('ready');
    `);
    const { root } = await mixedBoard();
    assert.deepStrictEqual(
      combined.ids,
      expectIds(
        root,
        (task) => task.type === 'feature' && task.priority === 'Major' && task.title.toLowerCase().includes('ready')
      )
    );
    // Each clause really narrows: without this the AND could be an OR, or two of
    // the three could be ignored, and the numbers would still line up.
    const typeOnly = await filtered(`clickIn('type-filter', 'tf-btn', { type: 'feature' });`);
    assert.ok(combined.ids.length < typeOnly.ids.length, 'adding a priority and a search narrowed nothing');

    const withLabels = await filtered(`
      clickIn('type-filter', 'tf-btn', { type: 'feature' });
      pickLabel('ui');
      pickLabel('docs');
    `);
    assert.deepStrictEqual(
      withLabels.ids,
      expectIds(
        root,
        (task) => task.type === 'feature' && (task.labels || []).some((l) => l === 'ui' || l === 'docs')
      ),
      'the label OR is not nested inside the AND with the other filters'
    );
  });
});

// The whole markup of the top modal — what `openModal` put on the page, so an
// assertion is about the dialog the person is looking at.
const TOP_MODAL = `document.body.children[document.body.children.length - 1].innerHTML`;

describe(`${GROUP}: the task detail`, () => {
  it("opens on a card's own fields", async () => {
    const { board, root } = await mixedBoard();
    const task = seededTasks(root).find((x) => x.status === 'open');
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        openTask(${JSON.stringify(task.id)});
        return JSON.stringify({ modals: modals.length, html: ${TOP_MODAL} });
      })()`
    );
    assert.strictEqual(out.modals, 1, 'openTask() opened no dialog');
    for (const shown of [task.id, task.title, task.type, task.status, task.created].concat(task.labels)) {
      assert.ok(out.html.includes(shown), `the task dialog does not show ${JSON.stringify(shown)}`);
    }
    assert.match(out.html, /role="dialog"|class="panel"/);
  });

  it('a card is opened by a click and by Enter, which is the keyboard reach it has always had', async () => {
    const { board, root } = await mixedBoard();
    const task = seededTasks(root).find((x) => x.status === 'backlog');
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        var card = scrollContainers.backlog.children[0];
        card.dispatch('click', {});
        var afterClick = modals.length;
        closeTop();
        card.dispatch('keydown', { key: 'Enter' });
        return JSON.stringify({ afterClick: afterClick, afterEnter: modals.length, id: card.dataset.id });
      })()`
    );
    assert.strictEqual(out.id, task.id);
    assert.strictEqual(out.afterClick, 1);
    assert.strictEqual(out.afterEnter, 1);
  });
});

describe(`${GROUP}: creating and editing a task`, () => {
  it('the new-task dialog writes a card doc/backlog.md records in the PROTOCOL §1 format', async () => {
    const { board, root } = await flowBoard();
    const before = seededTasks(root).length;
    const { out, calls } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        var overlay = openNewTask();
        overlay.querySelector('#nt-title').value = 'a card the dialog created';
        overlay.querySelector('#nt-type').value = 'bug';
        overlay.querySelector('#nt-priority').value = 'Critical';
        overlay.querySelector('#nt-description').value = 'why it was filed';
        overlay._ntLabels = ['ui'];
        await submitNewTask(overlay);
        return JSON.stringify({ modals: modals.length, error: overlay.querySelector('#nt-error').textContent });
      })()`
    );
    assert.strictEqual(out.error, '', 'the create dialog reported an error');
    assert.strictEqual(out.modals, 0, 'the dialog stayed open, so the write did not succeed');
    assert.ok(
      calls.some((c) => c.url === '/api/task' && c.method === 'POST'),
      'the dialog did not POST /api/task, which is the API it uses today'
    );

    const text = fs.readFileSync(backlogOf(root), 'utf8');
    const parsed = parseBacklog(text);
    assert.strictEqual(parsed.length, before + 1);
    const made = parsed[parsed.length - 1];
    assert.strictEqual(made.title, 'a card the dialog created');

    // agents/PROTOCOL.md §1, field by field and in its order — including the two
    // rules a hand-written block usually gets wrong: `closed` is the em dash
    // while the task is open, and `- labels:` exists only because this card
    // carries one.
    const block = text.slice(text.indexOf(`## ${made.id} `)).split(/\n## /)[0];
    const lines = block.split('\n');
    assert.strictEqual(lines[0], `## ${made.id} · Critical · a card the dialog created`);
    assert.strictEqual(lines[1], '- type: bug');
    assert.strictEqual(lines[2], '- status: backlog');
    assert.match(lines[3], /^- created: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.strictEqual(lines[4], '- closed: —');
    assert.strictEqual(lines[5], '- briefs: ');
    assert.strictEqual(lines[6], '- labels: ui');
    assert.ok(block.includes('why it was filed'));
    assert.ok(!block.includes('- depends:'), 'a card with no prerequisites must carry no depends line');
  });

  it('editing a task’s labels goes through the endpoint it uses today and lands in the file', async () => {
    const { board, root } = await flowBoard();
    const target = seededTasks(root).find((x) => x.status === 'review');
    const { calls } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        openTask(${JSON.stringify(target.id)});
        await setTaskLabels(${JSON.stringify(target.id)}, ['ui', 'edited']);
        return JSON.stringify({ alerts: alertCalls.length });
      })()`
    );
    assert.ok(
      calls.some((c) => c.url === `/api/task/${target.id}/labels` && c.method === 'POST'),
      'the label editor did not post to the labels endpoint'
    );
    const after = seededTasks(root).find((x) => x.id === target.id);
    assert.deepStrictEqual(after.labels, ['ui', 'edited']);
    const block = fs.readFileSync(backlogOf(root), 'utf8').split(`## ${target.id} `)[1].split(/\n## /)[0];
    assert.ok(block.includes('- labels: ui, edited'));
  });
});

describe(`${GROUP}: the start / run / review flows`, () => {
  it('a ready card dropped into In Progress starts it, and the file records the move', async () => {
    const { board, root } = await flowBoard();
    const startable = seededTasks(root).find((x) => x.status === 'ready' && (x.depends || []).length === 0);
    const { out, calls } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        var handled = await inProgressColumn.dispatch('drop', {
          preventDefault: function () {},
          dataTransfer: { getData: function () { return ${JSON.stringify(startable.id)}; } }
        });
        return JSON.stringify({ confirms: confirmCalls.length, alerts: alertCalls, handled: handled === undefined });
      })()`
    );
    assert.strictEqual(out.confirms, 1, 'the drop moved a card without asking');
    assert.deepStrictEqual(out.alerts, [], 'the start flow reported a failure');
    assert.ok(calls.some((c) => c.url === `/api/task/${startable.id}/start` && c.method === 'POST'));
    assert.strictEqual(seededTasks(root).find((x) => x.id === startable.id).status, 'in_progress');
  });

  it('the other three drops still walk exactly the transitions they are allowed', async () => {
    const { board, root } = await flowBoard();
    const before = seededTasks(root);
    const inBacklog = before.find((x) => x.status === 'backlog');
    const isOpen = before.find((x) => x.status === 'open');
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        function drop(zone, id) {
          return zone.dispatch('drop', {
            preventDefault: function () {},
            dataTransfer: { getData: function () { return id; } }
          });
        }
        await drop(openColumn, ${JSON.stringify(inBacklog.id)});
        await load();
        await drop(backlogColumn, ${JSON.stringify(isOpen.id)});
        await load();
        await drop(cancelStrip, ${JSON.stringify(isOpen.id)});
        await load();
        return JSON.stringify({ alerts: alertCalls });
      })()`
    );
    assert.deepStrictEqual(out.alerts, []);
    const after = new Map(seededTasks(root).map((task) => [task.id, task]));
    assert.strictEqual(after.get(inBacklog.id).status, 'open', 'backlog -> open no longer works');
    assert.strictEqual(after.get(isOpen.id).status, 'cancelled', 'open -> backlog -> cancelled no longer works');
  });

  it('a card offers exactly the session the status it is in raises, and says why when there is no command', async () => {
    const { board, root } = await mixedBoard();
    const byStatus = seededByStatus(root);
    // With no session command configured — the shipped default, and what
    // helpers/env.js restores — every action states its reason in place of a
    // button. That is the flow, not the absence of one.
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        function areaFor(id) {
          while (modals.length) closeTop();
          openTask(id);
          return ${TOP_MODAL};
        }
        var unconfigured = {
          open: areaFor(${JSON.stringify(byStatus.open[0])}),
          in_progress: areaFor(${JSON.stringify(byStatus.in_progress[0])}),
          review: areaFor(${JSON.stringify(byStatus.review[0])})
        };
        sessionsConfigured = { enabled: true, worker: true, orchestrator: true, profiles: [], profileUsedBy: {} };
        var configured = {
          backlog: areaFor(${JSON.stringify(byStatus.backlog[0])}),
          open: areaFor(${JSON.stringify(byStatus.open[0])}),
          in_progress: areaFor(${JSON.stringify(byStatus.in_progress[0])}),
          review: areaFor(${JSON.stringify(byStatus.review[0])})
        };
        return JSON.stringify({ unconfigured: unconfigured, configured: configured });
      })()`
    );

    // Configured: the button is there, in that status and in no other.
    assert.match(out.configured.open, /data-briefing-session=/);
    assert.match(out.configured.in_progress, /data-resume-session=/);
    assert.match(out.configured.review, /data-review-session=/);
    assert.doesNotMatch(out.configured.backlog, /data-briefing-session=|data-resume-session=|data-review-session=/);
    assert.doesNotMatch(out.configured.open, /data-resume-session=|data-review-session=/);
    assert.doesNotMatch(out.configured.in_progress, /data-briefing-session=|data-review-session=/);
    assert.doesNotMatch(out.configured.review, /data-briefing-session=|data-resume-session=/);

    // Unconfigured: the block is still drawn, and it carries the reason instead
    // of a control that could not work.
    for (const status of ['open', 'in_progress', 'review']) {
      assert.match(out.unconfigured[status], /card-action-why/, `${status} offers no reason for the missing session`);
      assert.doesNotMatch(
        out.unconfigured[status],
        /data-briefing-session=|data-resume-session=|data-review-session=/,
        `${status} offers a session start with no command configured`
      );
    }
  });

  it('the review flow still draws its closing block, and the lifecycle endpoints still answer', async () => {
    const { board, root } = await mixedBoard();
    const inReview = seededByStatus(root).review[0];
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        openTask(${JSON.stringify(inReview)});
        var overlay = modals[modals.length - 1];
        await loadClosingBlock(overlay, overlay._task);
        // The block is painted into the dialog's own [data-closing] host, which
        // in this fake DOM is a node of its own rather than a slice of the
        // overlay's markup — so it is read where the client wrote it.
        return JSON.stringify({ html: overlay.querySelector('[data-closing]').innerHTML });
      })()`
    );
    assert.match(out.html, /data-closing-accept|data-closing-rework/, 'a card in review lost its closing block');

    // The route table itself: every action the board can post is still routed,
    // an unknown one is still a 404, and /api/task is still POST-only. What each
    // handler DOES is owned by tests/create-task-api.test.js,
    // tests/close-loop-api.test.js, tests/return-to-backlog-api.test.js and
    // tests/labels-api.test.js; this is the boundary those tests stand on.
    const actions = ['cancel', 'open', 'backlog', 'briefing', 'start', 'rework', 'resume',
      'answer', 'profile', 'labels', 'review', 'done', 'remove-worktree'];
    for (const action of actions) {
      const res = await fetch(`${board.baseUrl}/api/task/${inReview}/${action}`);
      assert.strictEqual(res.status, 405, `/api/task/{id}/${action} is no longer a POST-only route`);
    }
    const unknown = await fetch(`${board.baseUrl}/api/task/${inReview}/promote`);
    assert.strictEqual(unknown.status, 404, 'an unknown task action is no longer refused by the router');
    const created = await fetch(`${board.baseUrl}/api/task`);
    assert.strictEqual(created.status, 405);
  });
});

describe(`${GROUP}: the watchdog and the status markers`, () => {
  it('every marker the board draws still appears for the state that raises it', async () => {
    const { board, root } = await mixedBoard();
    const byStatus = seededByStatus(root);
    const blocked = seededTasks(root).find((x) => (x.depends || []).length > 0);
    const inProgress = byStatus.in_progress[0];
    const inReview = byStatus.review[0];
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        ${BOARD_STATE}
        function cardFor(id) {
          var found = null;
          Object.keys(scrollContainers).forEach(function (st) {
            scrollContainers[st].children.forEach(function (c) { if (c.dataset.id === id) found = c; });
          });
          return found ? found.innerHTML : null;
        }
        var beforeWatchdog = cardFor(${JSON.stringify(inProgress)});
        // The two maps the board fills from /api/sessions, set here to the
        // shapes that endpoint sends — a running session, an unreadable process
        // tree, and one watchdog finding.
        sessionsById = new Map([[${JSON.stringify(inProgress)},
          { id: ${JSON.stringify(inProgress)}, status: 'running', treeUnknown: true, treeReason: 'powershell: no answer within 30000ms' }]]);
        watchdogById = new Map([[${JSON.stringify(inProgress)}, { kind: 'work-not-recorded', branches: ['task/x'] }]]);
        watchdogHead = 'main';
        render();
        var overlay = openTask(${JSON.stringify(inProgress)});
        return JSON.stringify({
          blocked: cardFor(${JSON.stringify(blocked.id)}),
          awaiting: cardFor(${JSON.stringify(inProgress)}),
          review: cardFor(${JSON.stringify(inReview)}),
          beforeWatchdog: beforeWatchdog,
          dialog: ${TOP_MODAL}
        });
      })()`
    );

    assert.match(out.blocked, /class="blocked-flag"/, 'the blocked marker is gone from a card with an open prerequisite');
    assert.match(out.awaiting, /class="awaiting-flag"/, 'the awaiting-answer marker is gone');
    assert.match(out.review, /class="round-flag"/, 'the rework-round marker is gone from a second-round card');
    assert.match(out.review, /class="review-flag/, 'the review-record marker is gone from a card in review');
    assert.match(out.awaiting, /class="session-flag/, 'the running-session marker is gone');
    assert.match(out.awaiting, /class="tree-flag"/, 'the unreadable-process-tree marker is gone');
    assert.match(out.awaiting, /class="watch-flag"/, 'the watchdog marker is gone from the card');
    assert.match(out.dialog, /class="watch-note"/, 'the watchdog finding is gone from the dialog');
    // The same card, before those maps were filled, carried none of the three —
    // so the assertions above are about the state and not about the card.
    assert.doesNotMatch(out.beforeWatchdog, /watch-flag|session-flag|tree-flag/);
  });
});

// ---------------------------------------------------------------------------
// the two contamination directions
// ---------------------------------------------------------------------------

// Everything the attention surface writes into the page and the task board
// never does. Attributes and class prefixes rather than words: a word can be a
// coincidence in a producer's own text, an attribute the client emits cannot.
const ATTENTION_MARKERS =
  /data-attention-index|data-attention-submit|data-attention-actor|data-attention-reason|data-attention-decide-again|data-attention-show-hidden|data-attention-confirm|class="attention-|attention-card|NEEDS_DECISION|WORTH_REVIEWING|INFORMATIONAL|UNCATEGORISED/;

// Everything the task board writes and an attention item never may: the three
// session starts, the stop, the log, the three closing actions, the label and
// profile editors, the brief link, the answer form, and the two things that
// make a node a TASK card — its status chip and its drag handle.
const LIFECYCLE_MARKERS =
  /data-briefing-session|data-resume-session|data-review-session|data-stop-session|data-session-log|data-closing-accept|data-closing-rework|data-closing-remove|data-label-drop|data-label-add|data-profile-select|data-brief=|data-answer|class="status-chip"|data-status=/;

describe(`${GROUP}: no attention control reaches an ordinary task card`, () => {
  it('neither a card nor a task dialog carries anything from the attention surface', async () => {
    const { board, root } = await mixedBoard();
    const inReview = seededByStatus(root).review[0];
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        ${BOARD_STATE}
        // The attention store is loaded FIRST, so this is a board that has the
        // items in hand and still draws none of them onto a task. Loading it
        // afterwards would leave the assertion true for want of data.
        await loadAttention();
        var beforeCards = cardHtml();
        openTask(${JSON.stringify(inReview)});
        return JSON.stringify({
          items: externalItemsCache.length,
          cards: beforeCards,
          dialog: ${TOP_MODAL}
        });
      })()`
    );
    assert.ok(out.items >= 2, 'the item store was empty, so this assertion proves nothing');
    assert.ok(out.cards.length >= 8);
    for (const card of out.cards) {
      assert.doesNotMatch(card, ATTENTION_MARKERS, 'an attention control appeared on an ordinary task card');
    }
    assert.doesNotMatch(out.dialog, ATTENTION_MARKERS, 'an attention control appeared in a task dialog');
  });
});

describe(`${GROUP}: no task lifecycle control reaches the attention surface`, () => {
  it('an attention card and an attention detail carry no lifecycle control', async () => {
    const { board } = await itemsOnlyBoard();
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        showView('attention');
        await loadAttention();
        var region = document.getElementById('attention').innerHTML;
        var overlay = openAttentionDetail(0);
        return JSON.stringify({
          items: externalItemsCache.length,
          tasks: tasks.length,
          region: region,
          detail: overlay ? ${TOP_MODAL} : null
        });
      })()`
    );
    assert.strictEqual(out.tasks, 0, 'the items-only fixture is not items-only any more');
    assert.ok(out.items >= 2, 'the attention surface drew no item, so this assertion proves nothing');
    assert.ok(out.detail, 'the attention detail did not open');
    assert.doesNotMatch(out.region, LIFECYCLE_MARKERS, 'a task lifecycle control appeared on an attention card');
    assert.doesNotMatch(out.detail, LIFECYCLE_MARKERS, 'a task lifecycle control appeared in an attention detail');
  });

  // ------------------------------------------------------------------------
  // EXPECTED RED until T-0514 merges. Do not weaken it.
  //
  // `showView()` sets `hidden` on `#board`, `#strip-done` and `#strip-cancelled`
  // and on nothing else, so the whole task-board filter bar — `+ NEW TASK`, the
  // type chips, the five priority toggles, BLOCKED, LABELS, the search box and
  // EXPORT EXCEL — stays on screen while ATTENTION is the visible view, acting
  // on a board the person cannot see. That is defect 11 of the track's §2, read
  // off a capture before this card was briefed, and T-0514 owns the fix.
  //
  // The assertion is the RULE and not today's behaviour, and it is written to
  // survive either shape of fix: a control counts as gone when it, or any
  // container above it in the shipped markup, carries `hidden`. So a fix that
  // wraps the group in one new element turns this green without being edited.
  // ------------------------------------------------------------------------
  it('[EXPECTED RED until T-0514] no task-only control is on the page while ATTENTION is the view', async () => {
    const { board } = await mixedBoard();
    const chains = new Map(TASK_ONLY_CONTROLS.map((id) => [id, selfAndAncestors(UI_HTML, id)]));
    const asked = [...new Set([].concat(...chains.values(), SHARED_CHROME))];
    const { out } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        function snapshot() {
          var hidden = {};
          ${JSON.stringify(asked)}.forEach(function (id) {
            hidden[id] = document.getElementById(id).hidden === true;
          });
          return hidden;
        }
        var onBoard = snapshot();
        showView('attention');
        await loadAttention();
        return JSON.stringify({
          view: currentView,
          onBoard: onBoard,
          hidden: snapshot(),
          attentionHidden: document.getElementById('attention').hidden === true
        });
      })()`
    );
    assert.strictEqual(out.view, 'attention');
    assert.strictEqual(out.attentionHidden, false);

    // The premise: every one of them is on the page while TASKS is the view.
    // Without this the assertion below would pass for a control that is hidden
    // for a reason of its own — `#label-filter` is hidden on a project where no
    // task carries a label — and would say nothing about the switch.
    for (const id of TASK_ONLY_CONTROLS) {
      assert.ok(
        !chains.get(id).some((step) => out.onBoard[step]),
        `#${id} is already off the page on TASKS, so this fixture measures nothing about it`
      );
    }

    const leaked = TASK_ONLY_CONTROLS.filter((id) => !chains.get(id).some((step) => out.hidden[step]));
    assert.deepStrictEqual(
      leaked,
      [],
      'these task-only controls are still on the Attention surface, acting on a board the person cannot ' +
        'see (track §2 defect 11, owned by T-0514): ' +
        leaked.map((id) => '#' + id).join(', ')
    );

    // The other half of the same rule, and the half a fix that hid too much
    // would break: the chrome both surfaces share must survive the switch.
    for (const id of SHARED_CHROME) {
      assert.strictEqual(out.hidden[id], false, `#${id} is board chrome and must stay on both surfaces`);
    }
  });
});

// ---------------------------------------------------------------------------
// the three scenarios of the track's §12
// ---------------------------------------------------------------------------

describe(`${GROUP}: S1 — the Kanban-only upgrade`, () => {
  it('a populated backlog with no doc/items.md loads clean and asks nothing about Attention', async () => {
    const { board, root } = await kanbanOnlyBoard();
    // The premise, checked rather than assumed: the scenario is about a project
    // that has never seen an external item.
    assert.ok(!fs.existsSync(path.join(root, 'doc', 'items.md')), 'the S1 fixture has an item store');

    const seeded = seededByStatus(root);
    const { out, noise } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        ${BOARD_STATE}
        var itemsRes = await fetch('/api/item');
        var itemsBody = await itemsRes.json();
        return JSON.stringify({
          boardError: boardError,
          noteHidden: document.getElementById('board-note').hidden === true,
          view: currentView,
          attentionHtml: document.getElementById('attention').innerHTML,
          modals: modals.length,
          alerts: alertCalls,
          switchText: document.getElementById('open-items').textContent,
          boardHtml: document.getElementById('board').innerHTML,
          columns: columnState(),
          itemStatus: itemsRes.status,
          items: itemsBody.items.length,
          unreadable: itemsBody.unreadable
        });
      })()`
    );

    assert.deepStrictEqual(noise, [], 'the page wrote to console on a project with no item store');
    assert.deepStrictEqual(out.alerts, [], 'the page raised an alert on a project with no item store');
    assert.strictEqual(out.boardError, null, 'a missing doc/items.md was reported as a board error');
    assert.strictEqual(out.noteHidden, true);
    assert.strictEqual(out.itemStatus, 200, 'a missing doc/items.md is no longer an empty store but a failure');
    assert.strictEqual(out.items, 0);
    assert.strictEqual(out.unreadable, 0);

    // TASKS is the landing view and the board is fully drawn (track D.2). The
    // second region ships `hidden` in the markup and is never even filled: this
    // person's session does not touch the attention store at all.
    assert.strictEqual(out.view, 'board');
    // By attribute, not by spelling (T-0527). Matching the tag verbatim made
    // every attribute added to that element fail an assertion about none of
    // them, and it chose a design once: T-0520's aria-labelledby went red here,
    // in a file that card was told not to edit, and moved into JS instead.
    const attention = tagAttributes(UI_HTML, 'section', 'attention');
    assert.ok(attention, 'the attention region is not a <section id="attention"> in the shipped markup');
    assert.ok('hidden' in attention, 'the attention region does not ship hidden in the markup');
    assert.strictEqual(out.attentionHtml, '', 'the attention region was drawn on a Kanban-only start-up');
    assert.strictEqual(out.modals, 0, 'something opened a dialog on start-up');
    for (const status of ACTIVE_COLUMNS.concat(STRIPS)) {
      assert.deepStrictEqual(out.columns[status].ids.slice().sort(), (seeded[status] || []).slice().sort());
    }

    // Nothing asks this person about Attention. The switch is chrome and stays;
    // what must be absent is a COUNT on it — the track's D.3 badge is "absent
    // when the count is zero", and this holds that true before the badge exists.
    assert.doesNotMatch(out.switchText, /\d/, 'the view switch carries a number on an empty inbox (track D.3)');
    assert.doesNotMatch(out.boardHtml, /attention/i, 'the task board itself mentions Attention');
  });

  it('and the board process itself says nothing about the missing store', async () => {
    const { board } = await kanbanOnlyBoard();
    assert.ok(board.alive(), 'the board died on a project with no item store');
    assert.doesNotMatch(board.getStderr(), /items|attention/i);
  });
});

describe(`${GROUP}: S2 — the Attention-only user`, () => {
  it('items without tasks: no task status is reachable from the attention surface', async () => {
    const { board } = await itemsOnlyBoard();
    const { out, calls } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        showView('attention');
        await loadAttention();
        var overlay = openAttentionDetail(0);
        return JSON.stringify({
          tasks: tasks.length,
          items: externalItemsCache.length,
          detail: ${TOP_MODAL}
        });
      })()`
    );
    assert.strictEqual(out.tasks, 0);
    assert.ok(out.items >= 2);
    // The three decision types are the whole of what this surface offers, and
    // none of them is a lifecycle transition: they append to the decision store
    // and touch no task.
    assert.deepStrictEqual(
      (out.detail.match(/data-attention-submit="([a-z]+)"/g) || []).sort(),
      ['data-attention-submit="approve"', 'data-attention-submit="note"', 'data-attention-submit="reject"']
    );
    assert.doesNotMatch(out.detail, LIFECYCLE_MARKERS);
    assert.ok(
      !calls.some((c) => c.url.startsWith('/api/task')),
      'the attention surface asked /api/task while drawing an item'
    );
  });
});

describe(`${GROUP}: S3 — mixed use, and the round trip`, () => {
  it('TASKS -> ATTENTION -> TASKS leaves doc/backlog.md byte for byte identical', async () => {
    const { board, root } = await decideBoard();
    const before = fs.readFileSync(backlogOf(root));
    const decisions = path.join(root, 'doc', 'decisions.md');
    const decisionsBefore = fs.existsSync(decisions) ? fs.readFileSync(decisions, 'utf8') : '';

    const { out, calls } = await onBoard(
      board,
      `(async function () {
        ${AFTER_LOAD}
        ${BOARD_STATE}
        ${CLICK_HELPERS}
        // A person at work on TASKS: a type chip, a priority, a label and some
        // typed search text.
        clickIn('type-filter', 'tf-btn', { type: 'feature' });
        clickIn('priority-filter', 'prio-toggle', { priority: 'Major' });
        pickLabel('docs');
        typeInSearch('ready');
        var before = columnState();
        var beforeFilters = {
          type: typeFilter,
          priorities: Array.from(priorityFilter).sort(),
          labels: Array.from(labelFilter).sort(),
          search: searchQuery,
          searchBox: document.getElementById('search-filter').value
        };

        // ...who now goes to ATTENTION, reads an item and records a decision.
        showView('attention');
        await loadAttention();
        var overlay = openAttentionDetail(0);
        var panel = overlay.querySelector('.panel');
        panel.querySelector('[data-attention-actor]').value = 'Dana';
        panel.querySelector('[data-attention-reason]').value = 'looked at it';
        await submitDecision(overlay, 'approve');
        var decisionError = panel.querySelector('[data-attention-error]').textContent;
        closeTop();

        // ...and comes back.
        showView('board');
        await load();
        return JSON.stringify({
          decisionError: decisionError,
          decisionsSeen: decisionsCache.length,
          same: JSON.stringify(before) === JSON.stringify(columnState()),
          filters: {
            type: typeFilter,
            priorities: Array.from(priorityFilter).sort(),
            labels: Array.from(labelFilter).sort(),
            search: searchQuery,
            searchBox: document.getElementById('search-filter').value
          },
          beforeFilters: beforeFilters,
          view: currentView,
          boardHidden: document.getElementById('board').hidden === true,
          attentionHidden: document.getElementById('attention').hidden === true
        });
      })()`
    );

    // The interaction really happened — without this the byte comparison below
    // would pass for a round trip in which nothing was done.
    assert.strictEqual(out.decisionError, '', 'the decision was refused, so nothing was exercised');
    assert.ok(out.decisionsSeen >= 1, 'no decision was recorded, so this round trip did nothing');
    const decisionsAfter = fs.existsSync(decisions) ? fs.readFileSync(decisions, 'utf8') : '';
    assert.ok(decisionsAfter.length > decisionsBefore.length, 'doc/decisions.md did not grow');

    // The bytes, not a parse of them.
    const after = fs.readFileSync(backlogOf(root));
    assert.ok(
      before.equals(after),
      'doc/backlog.md changed across a round trip through ATTENTION: ' +
        `${before.length} bytes before, ${after.length} after`
    );

    // And nothing on the way there or back asked /api/task.
    assert.deepStrictEqual(
      calls.filter((c) => c.url.startsWith('/api/task')).map((c) => c.url),
      [],
      'a request from the attention round trip reached /api/task'
    );

    assert.strictEqual(out.view, 'board');
    assert.strictEqual(out.boardHidden, false);
    assert.strictEqual(out.attentionHidden, true);
    assert.ok(out.same, 'the task board drew differently after the round trip');
    assert.deepStrictEqual(out.filters, out.beforeFilters, 'the round trip reset a filter or the search box');
    assert.ok(out.beforeFilters.priorities.length > 0 && out.beforeFilters.labels.length > 0);
  });
});

describe(`${GROUP}: the task CLI is unaffected by the item store`, () => {
  // WHAT IS NOT DUPLICATED HERE. Every one of these subcommands has its own
  // suite — tests/task-cli.test.js, tests/task-cli-status.test.js,
  // tests/task-cli-label.test.js, tests/task-cli-depends.test.js,
  // tests/task-cli-query.test.js, tests/task-cli-runnable.test.js,
  // tests/task-cli-summary.test.js, tests/task-cli-dispatch.test.js and
  // tests/task-cli-usage.test.js — and those own what each command DOES. The
  // question they cannot ask is this card's: a project that has grown an item
  // store and a decision store has to behave for the CLI exactly as one that
  // has not. So the same flow is run in both kinds of project and the two
  // results are compared against each other, not against a remembered string.
  it('the same flow in a project with items and in one without produces the same board', () => {
    const flow = (root) => {
      // The ordinary path a card walks: filed, labelled, opened, briefed — the
      // brief is what `ready` requires — made ready, then depended on.
      const steps = [
        ['add', '--type', 'feature', '--priority', 'Major', '--title', 'a card the CLI filed'],
        ['labels', 'T-0001', 'internal'],
        ['status', 'T-0001', 'open'],
        ['brief', 'T-0001', 'the-plan'],
        ['status', 'T-0001', 'ready'],
        ['add', '--type', 'bug', '--priority', 'Minor', '--title', 'a second card'],
        ['depends', 'T-0002', 'T-0001'],
        ['validate'],
      ];
      const codes = [];
      for (const args of steps) codes.push(runCli(root, args).status);
      const listed = runCli(root, ['list', '--json']);
      const doc = JSON.parse(listed.stdout);
      // `created` is a wall clock and is the one field that cannot match; every
      // other field is what this comparison is for.
      for (const task of doc.tasks) task.created = '<stamp>';
      return { codes, status: listed.status, doc };
    };

    const plain = makeRoot('cli-plain');
    const withItems = makeRoot('cli-items');
    seedItems(withItems);
    assert.ok(fs.existsSync(path.join(withItems, 'doc', 'items.md')), 'the item store was not written');

    const a = flow(plain);
    const b = flow(withItems);
    assert.deepStrictEqual(
      a.codes,
      [0, 0, 0, 0, 0, 0, 0, 0],
      `the CLI flow failed on a plain project: ${a.codes.join(',')}`
    );
    assert.deepStrictEqual(b.codes, a.codes, 'the CLI flow exited differently on a project carrying an item store');
    assert.strictEqual(b.status, a.status);
    assert.deepStrictEqual(b.doc, a.doc, 'the item store changed what `list --json` reports about the tasks');
  });

  it('and the CLI leaves the item store alone', () => {
    const root = makeRoot('cli-untouched');
    seedItems(root);
    const items = path.join(root, 'doc', 'items.md');
    const before = fs.readFileSync(items);
    assert.strictEqual(runCli(root, ['add', '--type', 'feature', '--priority', 'Major', '--title', 'x']).status, 0);
    assert.strictEqual(runCli(root, ['status', 'T-0001', 'open']).status, 0);
    assert.ok(before.equals(fs.readFileSync(items)), 'a task CLI command rewrote doc/items.md');
  });
});

// ---------------------------------------------------------------------------
// what only a browser can answer
// ---------------------------------------------------------------------------

// The check every browser case starts from: two stores read with blocking XHRs
// and handed to the page's own functions, exactly as tests/attention-browser.js
// does it. Synchronous, because only a synchronous throw is seen by the runner.
const BROWSER_PRELUDE = `
  function g(u){
    var x = new XMLHttpRequest();
    x.open('GET', u, false);
    x.send(null);
    if (x.status !== 200) throw new Error('kanban-regression: GET ' + u + ' answered ' + x.status);
    return JSON.parse(x.responseText);
  }
  function shown(id){ return getComputedStyle(document.getElementById(id)).display; }
  // Rendered at all — NOT computed display, which on a descendant of a
  // display:none element still reports the descendant's own value and would
  // read as visible. An element inside a hidden container has no client rects.
  function rendered(id){ return document.getElementById(id).getClientRects().length > 0; }
  // In the accessibility tree: \`hidden\` on the element or on any ancestor takes
  // it out. Walked rather than read off one node, so a fix that hides a
  // container is seen exactly as one that hides each control.
  function inTree(id){
    for (var el = document.getElementById(id); el; el = el.parentElement) {
      if (el.hidden === true) return false;
    }
    return true;
  }
  function enter(){
    externalItemsCache = g('/api/item').items;
    decisionsCache = g('/api/decision').decisions;
    showView('attention');
    renderAttention();
  }
`;

/**
 * Drive a real browser against a real board with `snippet`. Returns the capture
 * result; a snippet that throws is reported by tools/screenshot.mjs as a failed
 * capture, which this turns into a failed assertion.
 */
async function inBrowser(t, seed, snippet, why) {
  const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
  const browser = shot.findBrowser();
  if (!browser) {
    t.skip(
      'no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser()); ' +
        `the fake-DOM proofs in this file still ran, but ${why} did not — and the fake DOM ` +
        'is NOT a stand-in for it: it has no styles, no layout and no ancestry'
    );
    return null;
  }
  const root = makeRoot(seed.name);
  seed.run(root);
  const outDir = makeRoot(`${seed.name}-out`);
  const result = await shot.run({
    argv: ['--eval', snippet, '--out', path.join(outDir, 'shot.png'), '--browser', browser],
    env: { ...process.env, AGENTBOARD_ROOT: root },
    log: () => {},
  });
  assert.ok(result, 'the capture produced no result');
  assert.ok(fs.existsSync(result.file), 'the capture reported success but left no picture');
  return result;
}

const MIXED_SEED = {
  name: 'browser-mixed',
  run: (root) => {
    seedBoard(root);
    seedItems(root);
  },
};

describe(`${GROUP}: in a real browser`, () => {
  it('the task board is really gone under ATTENTION and really back afterwards, with its filters intact', async (t) => {
    await inBrowser(
      t,
      MIXED_SEED,
      `(function(){
        ${BROWSER_PRELUDE}
        if (shown('board') === 'none') throw new Error('kanban-regression: the board was not displayed to begin with');
        var columns = document.getElementById('board').children.length;
        if (columns !== ${ACTIVE_COLUMNS.length}) {
          throw new Error('kanban-regression: expected ${ACTIVE_COLUMNS.length} columns, saw ' + columns);
        }
        var cards = document.querySelectorAll('#board .card').length;
        if (cards === 0) throw new Error('kanban-regression: the board drew no card, so nothing below is measured');

        // A person at work: a type chip, a priority, and some typed search text.
        document.querySelector('[data-type="feature"]').click();
        document.querySelector('[data-priority="Major"]').click();
        var search = document.getElementById('search-filter');
        search.value = 'ready';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        var before = document.getElementById('board').innerHTML;
        var filtered = document.querySelectorAll('#board .card').length;

        enter();
        if (shown('board') !== 'none') {
          throw new Error('kanban-regression: FAILED - the task board is still displayed under ATTENTION (display: ' + shown('board') + ')');
        }
        if (shown('strip-done') !== 'none' || shown('strip-cancelled') !== 'none') {
          throw new Error('kanban-regression: FAILED - a done/cancelled strip is still displayed under ATTENTION');
        }
        if (document.querySelectorAll('#board .card')[0] && document.querySelectorAll('#board .card')[0].getClientRects().length) {
          throw new Error('kanban-regression: FAILED - a task card is still rendered under ATTENTION');
        }
        // The chrome both surfaces share must survive the switch.
        ${JSON.stringify(SHARED_CHROME)}.forEach(function (id) {
          if (!rendered(id) || !inTree(id)) {
            throw new Error('kanban-regression: FAILED - shared board chrome #' + id + ' left the page on ATTENTION');
          }
        });

        showView('board');
        if (shown('board') === 'none') throw new Error('kanban-regression: FAILED - the board did not come back');
        if (getComputedStyle(document.getElementById('attention')).display !== 'none') {
          throw new Error('kanban-regression: FAILED - the attention view is still displayed over the board');
        }
        if (document.getElementById('board').innerHTML !== before) {
          throw new Error('kanban-regression: FAILED - the board was redrawn differently by the round trip');
        }
        if (document.querySelectorAll('#board .card').length !== filtered) {
          throw new Error('kanban-regression: FAILED - the round trip changed how many cards the filters select');
        }
        if (searchQuery !== 'ready' || search.value !== 'ready' || typeFilter !== 'feature' || !priorityFilter.has('Major')) {
          throw new Error('kanban-regression: FAILED - the round trip reset a filter or the search box');
        }
      })()`,
      'the only proof that the hidden board is not merely invisible'
    );
  });

  // EXPECTED RED until T-0514 merges. The authoritative form of the same rule
  // the fake-DOM case above states: a browser can be asked whether a control is
  // laid out at all and whether it is in the accessibility tree, and neither
  // question has an answer on a fake DOM. Do not weaken it.
  it('[EXPECTED RED until T-0514] no task-only control is rendered or focusable under ATTENTION', async (t) => {
    await inBrowser(
      t,
      MIXED_SEED,
      `(function(){
        ${BROWSER_PRELUDE}
        var ids = ${JSON.stringify(TASK_ONLY_CONTROLS)};
        ids.forEach(function (id) {
          if (!rendered(id)) throw new Error('kanban-regression: #' + id + ' is not on the task board to begin with');
        });
        enter();
        var leaked = ids.filter(function (id) { return rendered(id) || inTree(id); });
        if (leaked.length) {
          throw new Error(
            'kanban-regression: FAILED - these task-only controls are still on the Attention surface, ' +
            'acting on a board the person cannot see (track §2 defect 11, owned by T-0514): #' + leaked.join(', #')
          );
        }
        // Focus is the second half of the same claim: a control that cannot be
        // reached by Tab is one a keyboard user cannot press by accident.
        var focusable = [].slice.call(document.querySelectorAll(
          'header a[href], header button:not([disabled]), header input:not([disabled]), header select:not([disabled])'
        )).filter(function (el) { return el.getClientRects().length > 0; });
        var stray = focusable.filter(function (el) {
          return ids.some(function (id) {
            var host = document.getElementById(id);
            return host === el || (host && host.contains(el));
          });
        });
        if (stray.length) {
          throw new Error('kanban-regression: FAILED - ' + stray.length + ' task-only control(s) are still reachable by Tab under ATTENTION');
        }
        showView('board');
        ids.forEach(function (id) {
          if (!rendered(id)) throw new Error('kanban-regression: FAILED - #' + id + ' did not come back with the board');
        });
      })()`,
      'the only proof that a leaked control is really on the page'
    );
  });
});
