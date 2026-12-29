'use strict';

// T-0387. `doc/backlog.md` is written by coding agents and travels in the
// repository; the board reads it and builds its DOM with innerHTML. Two of its
// fields — `created` and `closed` — reached that innerHTML raw, in cardEl() and
// in openTask(), and so did a brief's filename in openBrief(). There is no CSP,
// so four lines in a tracked file put script in the board's own origin, where
// POST /api/task/:id/start dispatches a coding agent into a worktree.
//
// The project had already hardened this once, for setProjectName(), with a
// comment and a test, and the reasoning was not carried to the rest. So this
// file does not assert that those three values are escaped. It asserts two
// properties that a NEW raw value fails:
//
//   1. the scan — every `${...}` in an HTML-producing template literal of
//      ui/index.html is a safe form or is named in ALLOWED with its reason. A
//      hole nobody has judged fails, whatever it holds;
//   2. the render — a task whose every field carries a payload, taken through
//      the real parser and the real client, produces no markup anywhere the
//      client writes innerHTML. The fields come from the parser's own
//      KNOWN_FIELDS, so a field added there is covered without editing this.
//
// What neither can see is written down at the bottom of this file.

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { parseBacklog, KNOWN_FIELDS } = require('../server/parser.js');
const { htmlHoles, templates } = require('./helpers/template-scan.js');
const {
  loadHtml,
  loadUiScript,
  createSandbox,
  runInSandbox,
  recordInnerHtml,
  recordInnerHtmlAsync,
} = require('./helpers/ui-harness.js');

const UI_SRC = loadUiScript();
// The scanner reads the extracted script; a reader opens the HTML file. This is
// the difference between the two line numbers.
const SCRIPT_LINE_OFFSET = loadHtml().slice(0, loadHtml().indexOf(UI_SRC)).split('\n').length - 1;

// =====================================================================
// 1. the scan
// =====================================================================

// Calls whose result is markup by construction, whatever they are handed.
//   esc()        — the escaper itself;
//   md()         — escapes its input before it renders any of it;
//   t()          — a string from the I18N dictionary a few hundred lines above,
//                  which is this file's own source and not data;
//   xmlEscape()  — the same as esc(), for the sheet the XLSX export builds;
//   *Html()      — a fragment builder, whose own template this scan reads too.
const SAFE_CALLS = [/^esc\(/, /^md\(/, /^t\(/, /^xmlEscape\(/, /^[A-Za-z_$][\w$]*Html\(/];

// A quoted string, the whole expression and nothing else: text written in this
// file's own source, which no backlog can reach.
const LITERAL_RE = /^(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")$/;

// The literal an interpolation is replaced by once its own template has been
// taken out of the expression — the nested template is scanned as its own
// entry, so what remains here is only the shape around it.
const BLANKED = "''";

/**
 * Holes that are not a safe call and are safe anyway, each with the reason.
 * Written out one by one on purpose: the point of this list is that adding to
 * it is a decision somebody makes and a reviewer sees, and that a hole nobody
 * has judged is a failure rather than a default.
 */
const ALLOWED = new Map([
  ['briefControls(task)', 'Task fields only choose a branch. All markup consists of fixed buttons and static translations.'],
  // --- composed fragments: a local holding markup this scan has already read
  ['innerHTML', 'openModal\'s parameter — the dialog body its caller composed'],
  ['actions', 'closingContentHtml: closingActionHtml() output'],
  ['action', 'sessionActionHtml / closingActionHtml: a fragment built two lines above'],
  ['exit', 'costRunHtml: a fragment built from esc(tFill(...))'],
  ['hint', 'depLinkHtml: a title attribute built from esc(t(...))'],
  ['merge', 'closingContentHtml: a fragment built from esc(t(...))'],
  ['note', 'profileSelectHtml: a fragment built from esc(noteText)'],
  ['options', 'profileSelectHtml / labelEditorHtml: <option> list built from esc(value)'],
  ['partial', 'costBlockHtml: a fragment built from esc(tFill(...))'],
  ['priorityOptions', 'newTaskFormHtml: built from PRIO_ORDER, the page\'s own key set'],
  ['rows', 'closingContentHtml: a <dt>/<dd> pair built from esc(t(...))'],
  ['soFar', 'costBlockHtml: a fragment built from esc(t(...))'],
  ['tokens', 'costBlockHtml: a fragment built from esc(tFill(...))'],
  ['tokensPartial', 'costBlockHtml: a fragment built from esc(t(...))'],
  ['typeOptions', 'newTaskFormHtml: built from NEW_TASK_TYPES, a page constant'],
  ['why', 'closingActionHtml: a fragment built from esc(t(...))'],
  ['cells', 'buildSheetXml: <c> elements built from xmlEscape(value)'],
  ['sectionBodyHtml', 'attentionSectionHtml (T-0510): the section body its caller built, each builder scanned as its own entry'],
  ['foldBodyHtml', 'attentionFoldHtml (T-0518): the collapsed section body its caller built, each builder scanned as its own entry'],
  ['cue', 'attentionCardCueHtml (T-0517, T-0519): attentionTrustCueHtml(), attentionQualifierCueHtml() and attentionConfidenceHtml() concatenated, each scanned as its own entry'],
  ['extra', 'attentionGroupHeadHtml (T-0542, D.16): the second number, empty or a fragment built from esc(tFill(...)) — the nested template is scanned as its own entry'],

  // --- lists of fragments each of which this scan reads on its own
  ["options.join('')", 'profileSelectHtml: the <option> list above'],
  [`task.briefs.map((b) => ${BLANKED}).join('')`, 'openTask: the nested template is scanned as its own entry'],
  ["depends.map(depLinkHtml).join('')", 'openTask: depLinkHtml escapes every value it renders'],
  ["runs.map((run) => costRunHtml(run, now)).join('')", 'costBlockHtml: costRunHtml escapes every value it renders'],
  ["columns.map(([key], i) => cell(i, 1, t(key))).join('')", 'buildSheetXml: cell() is xmlEscape() plus a <c> wrapper'],
  [
    `keys.map((k) => ${BLANKED}).join('')`,
    'itemEntriesHtml (T-0489): the nested template escapes both the key and the value (itemValueHtml)',
  ],
  ["evidence.map(itemEvidenceEntryHtml).join('')", 'itemEvidenceHtml (T-0489): itemEvidenceEntryHtml escapes every value it renders'],
  [
    "counts.map((c) => attentionTrustChipHtml(c.cls, c.n)).join('')",
    'attentionTrustCueHtml (T-0519): attentionTrustChipHtml escapes every value it renders, and its inputs are a page constant and a count',
  ],
  [
    `entries.map((entry) => ${BLANKED}).join('')`,
    'attentionListHtml (T-0510): the nested template is scanned as its own entry and escapes the entry',
  ],
  [
    "list.map((d) => attentionDecisionRowHtml(d, ambiguous)).join('')",
    'attentionHistoryHtml (T-0510): attentionDecisionRowHtml escapes every value it renders',
  ],
  [
    "DECISION_TYPES.map(attentionSubmitButtonHtml).join('')",
    'attentionFormHtml (T-0510): built from DECISION_TYPES, a page constant, through a builder this scan reads',
  ],
  [
    "drawn.map((group) => attentionGroupSectionHtml(group, shown.filter((e) => e.item.attention.group === group), decisions)).join('')",
    'attentionViewHtml (T-0510): the section list, built by a builder this scan reads',
  ],

  // --- values the page owns, which no file can reach
  ['color', 'STATUS_COLOR[task.status] — a CSS colour from the page, keyed by the enum-clamped status'],
  ['SESSION_CLASS[state]', 'a class name from the page\'s own map, keyed by sessionState()'],
  ['line.tone', 'closingStateLine() returns one of three literals written here'],
  ['statusLabel(st)', 'statusLabel() is t(STATUS_LABEL_KEY[st]) — the I18N dictionary'],
  ['t(STATUS_STRIP_LABEL_KEY[st])', 'the I18N dictionary, keyed by a page constant'],
  ['attr', 'sessionActionHtml: the data-* attribute name its caller passed as a literal'],
  ['cls', 'reviewChipHtml: the review marker\'s class name, passed by its caller as a literal'],
  ['p', 'newTaskFormHtml: a key of PRIO_ORDER'],
  ['ty', 'newTaskFormHtml: a member of NEW_TASK_TYPES'],
  ['colLetter(colIdx)', 'buildSheetXml: returns [A-Z]+ by construction'],
  ['rowNum', 'buildSheetXml: a number'],
  ['h[1].length', 'md(): the length of a heading\'s "#" run'],
  ['h[2]', 'md(): the heading text, already escaped by esc(src) at the top of md()'],
]);

// The offset just past the `(` that `expr[open]` opens, or -1 when it is not
// balanced within the expression. Only parentheses matter: an expression that
// reaches this point has already had its strings and templates removed.
function afterCall(expr, open) {
  let depth = 0;
  for (let i = open; i < expr.length; i++) {
    if (expr[i] === '(') depth++;
    else if (expr[i] === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

// The index of a top-level `?` that opens a conditional, or -1. `?.` and `??`
// are not conditionals and are stepped over.
function ternaryQuestion(expr) {
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === '?' && depth === 0) {
      if (expr[i + 1] === '.' || expr[i + 1] === '?') {
        i++;
        continue;
      }
      return i;
    }
  }
  return -1;
}

// The `:` matching the `?` at `question`, or -1. Nested conditionals inside the
// consequent take their own `:` with them.
function ternaryColon(expr, question) {
  let depth = 0;
  let pending = 0;
  for (let i = question + 1; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (depth === 0 && ch === '?' && expr[i + 1] !== '.' && expr[i + 1] !== '?') pending++;
    else if (depth === 0 && ch === ':') {
      if (pending === 0) return i;
      pending--;
    }
  }
  return -1;
}

/**
 * The values a hole can actually put into the page. A nested template becomes
 * BLANKED (it is scanned as its own entry) and a conditional becomes its two
 * branches — its condition renders nothing and is not judged.
 */
function outputsOf(expr) {
  let flat = '';
  for (let i = 0; i < expr.length; ) {
    if (expr[i] === '`') {
      const tpl = templates(expr.slice(i))[0];
      flat += BLANKED;
      i += tpl.end;
      continue;
    }
    flat += expr[i];
    i++;
  }
  flat = flat.trim();
  const question = ternaryQuestion(flat);
  if (question === -1) return [flat];
  const colon = ternaryColon(flat, question);
  if (colon === -1) return [flat];
  return [
    ...outputsOf(flat.slice(question + 1, colon).trim()),
    ...outputsOf(flat.slice(colon + 1).trim()),
  ];
}

/** Why this output is safe, or null when nothing here vouches for it. */
function verdictFor(output) {
  const value = output.replace(/\s+/g, ' ').trim();
  if (LITERAL_RE.test(value)) return 'a literal';
  for (const re of SAFE_CALLS) {
    if (re.test(value) && afterCall(value, value.indexOf('(')) === value.length) return 'a safe call';
  }
  if (/^[A-Za-z_$][\w$.[\]']*\.length$/.test(value)) return 'a count';
  return ALLOWED.has(value) ? ALLOWED.get(value) : null;
}

/** Every hole of `src` that nothing vouches for. */
function unvouched(src) {
  return htmlHoles(src).filter((hole) => outputsOf(hole.expr).some((out) => verdictFor(out) === null));
}

describe('every hole in the board\'s markup is judged (T-0387)', () => {
  it('no value reaches innerHTML unescaped and unexplained', () => {
    const found = unvouched(UI_SRC).map(
      (hole) => `  ui/index.html:${hole.line + SCRIPT_LINE_OFFSET}  \${${hole.expr}}`
    );
    assert.deepStrictEqual(
      found,
      [],
      'These template holes are neither an escaped value nor listed in ALLOWED in ' +
        'tests/ui-xss.test.js. Wrap the value in esc(), write it with textContent, ' +
        'or add it to ALLOWED with the reason it cannot carry markup:\n' +
        found.join('\n')
    );
  });

  // The mistake this guard exists for is the NEXT raw value, not the three that
  // were found. Proved on sources of its own rather than by un-escaping
  // ui/index.html, so that the proof runs on every green suite.
  it('fails on a new raw value, in the shapes one actually gets written in', () => {
    const mistakes = [
      'x.innerHTML = `<span>${task.created}</span>`;',
      'x.innerHTML = `<span title="${record.treeReason}">!</span>`;',
      'x.innerHTML = `<b>${tFill("k", { branch: state.branch })}</b>`;',
      'x.innerHTML = `<b>${esc(a) + b.title}</b>`;',
      'x.innerHTML = `<ul>${list.map((it) => it.title).join("")}</ul>`;',
      'x.innerHTML = `<b>${flag ? esc(a) : b.title}</b>`;',
      'x.innerHTML = `<b>${cost.tokens}</b>`;',
    ];
    for (const src of mistakes) {
      assert.strictEqual(unvouched(src).length, 1, `not caught: ${src}`);
    }
  });

  it('passes the shapes the board already uses, so the rules are not vacuous', () => {
    const fine = [
      'x.innerHTML = `<span>${esc(task.created)}</span>`;',
      'x.innerHTML = `<span>${t("created_label")}</span>`;',
      'x.innerHTML = `<div>${cardLabelsHtml(task)}</div>`;',
      'x.innerHTML = `<b>${flag ? esc(a) : ""}</b>`;',
      'x.innerHTML = `<b>${flag ? `<i>${esc(a)}</i>` : ""}</b>`;',
      'x.innerHTML = `<span>${task.briefs.length}</span>`;',
    ];
    for (const src of fine) {
      assert.deepStrictEqual(unvouched(src), [], `wrongly flagged: ${src}`);
    }
  });

  // esc() escapes & < > " and not '. That is enough for every attribute this
  // page writes because every attribute this page writes is double-quoted, and
  // an unquoted one is worse still: a space in the value adds an attribute of
  // its own, escaped or not.
  it('no hole sits in a single-quoted or unquoted attribute', () => {
    const bad = htmlHoles(UI_SRC).filter((hole) => hole.context !== 'open');
    assert.deepStrictEqual(
      bad.map((hole) => `ui/index.html:${hole.line + SCRIPT_LINE_OFFSET} (${hole.context})`),
      []
    );
    // ... and the check itself sees both, or the emptiness above says nothing.
    assert.strictEqual(htmlHoles('x = `<b title=\'${a}\'>`;')[0].context, 'attr-single');
    assert.strictEqual(htmlHoles('x = `<b data-id=${a}>`;')[0].context, 'attr-unquoted');
    assert.strictEqual(htmlHoles('x = `<b title="${a}">`;')[0].context, 'open');
  });

  // esc() takes any value, not only a string. It matters because the reason a
  // sink gets left raw is often that escaping it looked wrong: a number, a
  // field that may be absent. An escaper that throws on those is an escaper
  // people route around.
  it('esc() escapes whatever it is handed', () => {
    const sandbox = createSandbox();
    const out = runInSandbox(
      UI_SRC,
      sandbox,
      `[esc('a${LT}b'), esc(7), esc(null), esc(undefined), esc(['${LT}x'])].join('|')`
    );
    assert.strictEqual(out, 'a&lt;b|7|||&lt;x');
  });

  it('every entry in ALLOWED is still a hole in the file', () => {
    const live = new Set();
    for (const hole of htmlHoles(UI_SRC)) for (const out of outputsOf(hole.expr)) live.add(out);
    const dead = [...ALLOWED.keys()].filter((key) => !live.has(key));
    assert.deepStrictEqual(dead, [], 'ALLOWED entries whose hole is gone — delete them');
  });
});

// =====================================================================
// 2. the render
// =====================================================================

// Written with escapes, not raw angle brackets: a payload is data here, and
// tests/tracked-file-integrity.test.js is the neighbour that cares what bytes
// this repository stores.
const LT = '<';
const GT = '>';

// The payload of the report that filed this card, verbatim: it needs no click,
// it fires on load, and /api/task/:id/start dispatches an agent. Its handler is
// a quoted string rather than part of the template so that the scan in
// tests/suite-hygiene.test.js reads it as the prose it is and does not ask this
// file to import the bounded fetch it never calls.
const HANDLER = "fetch('/api/task/T-0007/start',{method:'POST'})";
const ATTACK = `${LT}img src=x onerror="${HANDLER}"${GT}`;

// One marker per field, short enough to survive the label cap (32 characters)
// so that no field is dropped before it can be rendered.
const marker = (field) => `${LT}b x=${field}${GT}`;

// A backlog whose every field carries its own marker. The field list is the
// parser's, so a field added to KNOWN_FIELDS is covered here on the day it is
// added rather than on the day someone remembers this file.
function hostileBacklog() {
  const lines = [`## T-9999 · Minor · ${marker('title')}`];
  for (const field of KNOWN_FIELDS) lines.push(`- ${field}: ${marker(field)}`);
  lines.push(`- ${marker('unknown-field')}: ${marker('unknown-value')}`);
  lines.push('', marker('description'), '');
  return lines.join('\n');
}

// Runs the real client over `tasks`, then `code`, and returns whatever `code`
// evaluates to. One call: runInSandbox only hands back the value of its third
// argument.
function inClient(tasks, code, overrides) {
  const sandbox = createSandbox(overrides);
  return runInSandbox(UI_SRC, sandbox, `tasks = ${JSON.stringify(tasks)};\n${code}`);
}

// The rest of what a board reads off disk, all of it hostile and all of it
// hung on the task being drawn: the session registry (a JSON file the server
// writes), what the sessions cost, and the watchdog's findings. Declaring a
// profile is what makes openTask draw the profile selector at all.
const WORLD = `
  sessionsConfigured = { ...sessionsConfigured, profiles: ['${marker('declared-profile')}'] };
  sessionsById = new Map([['T-9999', {
    status: 'ended', exitCode: 1, treeUnknown: true, treeReason: '${marker('treeReason')}',
  }]]);
  costsById = new Map([['T-9999', {
    sessions: 1, complete: true, dropped: 0, tokens: 5, tokenSessions: 1,
    entries: [{ kind: '${marker('sessionKind')}', durationMs: 1000, outcome: 'failed', exitCode: 1 }],
  }]]);
  watchdogById = new Map([['T-9999', { kind: 'done-not-merged', branches: ['${marker('branch')}'] }]]);
`;

// Every innerHTML the client writes while it draws this task, on the board and
// in its dialog. Recorded off the fake DOM rather than collected from the calls
// this test makes, so a sink inside a path it did not know it was driving is
// caught too.
function drawTask(task) {
  return recordInnerHtml(() =>
    inClient([task], `${WORLD}\ncardEl(tasks[0]); openTask(tasks[0].id);`)
  );
}

const rawMarkup = (log) => log.filter((entry) => entry.html.includes(LT + 'b ') || entry.html.includes(LT + 'img'));

// A task exactly as the board holds one, for the tests that drive the client on
// its own — the UI must escape whatever it is handed, and the parser's clamp is
// asserted separately. Both halves, never either.
const taskWith = (fields) => ({
  id: 'T-9999',
  priority: 'Minor',
  title: 'a title',
  type: 'feature',
  status: 'backlog',
  created: '2026-01-01 00:00:00',
  closed: '',
  briefs: [],
  labels: [],
  depends: [],
  profile: '',
  reworked: null,
  extra: {},
  description: '',
  ...fields,
});

describe('nothing that comes out of a file is markup (T-0387)', () => {
  it('a card and its dialog render every hostile field as text', () => {
    const [task] = parseBacklog(hostileBacklog());
    const log = drawTask(task);
    assert.ok(log.length >= 2, 'the card and the dialog both write innerHTML');
    assert.deepStrictEqual(
      rawMarkup(log).map((entry) => entry.html),
      [],
      'a value from doc/backlog.md reached innerHTML as markup'
    );
  });

  it('and the fields that survive the parser really did reach the page', () => {
    const [task] = parseBacklog(hostileBacklog());
    const html = drawTask(task)
      .map((entry) => entry.html)
      .join('\n');
    // Not a formality: without this the test above passes just as well on a
    // fixture the client never rendered at all (T-0182). Each of these is a
    // field the parser passes through, so each must be on the page — escaped.
    for (const field of [
      'title',
      'profile',
      'labels',
      'description',
      // and the files beside the backlog, from WORLD
      'declared-profile',
      'treeReason',
      'sessionKind',
      'branch',
    ]) {
      assert.ok(
        html.includes(`&lt;b x=${field}&gt;`),
        `${field} never reached the page, so nothing was proved about it`
      );
    }
    // And the clamped ones are absent in BOTH spellings, which is the parser
    // doing the work rather than the escape — `created` and `closed` are on
    // this list from this card onwards.
    for (const field of ['type', 'status', 'created', 'closed', 'briefs', 'depends', 'reworked']) {
      assert.ok(!html.includes(`x=${field}`), `${field} is clamped at the parser and must not appear`);
    }
  });

  // Driven with a task object, not with a file: the parser's clamp would eat
  // this payload before the client ever saw it, and it is the client's own
  // escaping that is being proved here. A board reading a backlog written by a
  // future version — or by anything else that produced a task — has exactly
  // this much protection left.
  it('the reported payload renders as text on the card and in the dialog', () => {
    const log = drawTask(taskWith({ created: ATTACK, closed: ATTACK, status: 'done' }));
    const card = log.find((entry) => entry.className.includes('card'));
    const dialog = log.find((entry) => entry.className.includes('overlay'));
    assert.ok(card && dialog, 'the card and the dialog were both drawn');
    for (const [where, html] of [['card', card.html], ['dialog', dialog.html]]) {
      assert.ok(!html.includes(LT + 'img'), `the payload must not be markup (${where})`);
      assert.ok(html.includes('&lt;img src=x onerror='), `the payload must be shown, as text (${where})`);
    }
  });

  it('a title, a label and a profile carrying markup render as text too', () => {
    const log = drawTask(
      taskWith({ title: marker('title'), labels: [marker('label')], profile: marker('profile') })
    );
    const html = log.map((entry) => entry.html).join('\n');
    assert.deepStrictEqual(rawMarkup(log).map((entry) => entry.html), []);
    for (const field of ['title', 'label', 'profile']) {
      assert.ok(html.includes(`&lt;b x=${field}&gt;`), `${field} never reached the page`);
    }
  });

  it('a hostile stamp is emptied by the parser before any of that', () => {
    const [task] = parseBacklog(
      ['## T-9999 · Minor · anything', '- type: feature', '- status: backlog', `- created: ${ATTACK}`, ''].join('\n')
    );
    assert.strictEqual(task.created, '', 'a value that is not a date is not a date');
    assert.strictEqual(task.stampText.created, ATTACK, 'and the file keeps what it said');
  });

  // POSIX only in the wild: BRIEF_FILE_RE allows `[^\/]*` in the slug, so
  // `T-0001-01-<img ...>.md` is a legal brief filename on Linux and macOS, and
  // the server answers path.basename(file). Win32 refuses `<`, `>` and `"` in a
  // filename, so this half of the defect cannot be reproduced with a real file
  // on the machine this suite most often runs on — which is exactly why it is
  // asserted against the response rather than against a file.
  it('a brief filename carrying markup renders as text', async () => {
    const file = `T-9999-01-${marker('brief')}.md`;
    const log = await recordInnerHtmlAsync(() =>
      inClient([], `openBrief('T-9999-01');`, {
        fetch: () =>
          Promise.resolve({ ok: true, status: 200, json: async () => ({ file, markdown: 'body' }) }),
      })
    );
    const html = log.map((entry) => entry.html).join('\n');
    assert.ok(!html.includes(LT + 'b '), 'the filename must not be markup');
    assert.ok(html.includes('&lt;b x=brief&gt;'), 'the filename must be shown, as text');
  });
});

// =====================================================================
// What this file cannot see
// =====================================================================
// The scan reads TEMPLATE LITERALS. Markup built by concatenating quoted
// strings ('<li>' + value + '</li>') is invisible to it; the render test is
// what covers those, and only for the values it feeds.
//
// The scan judges a hole by its text, not by what the value holds at run time.
// `${someHtml}` where `someHtml` is a local built from a raw value passes here
// and is caught, if at all, by the render test.
//
// The render test drives cardEl(), openTask() and openBrief(), with hostile
// values in the backlog, the session registry, the cost records and the
// watchdog's findings. It does not reach the parts of the dialog that only
// exist after a server answer — the closing block's branch and worktree paths,
// the session log — nor the XLSX export. Those are markup the scan reads and
// no payload is pushed through them here.
//
// Neither sees an attack that needs no markup at all: a `javascript:` URL in an
// href, a style value, an event handler assigned as a property. The board
// writes none of those from data today, and the scan would flag the hole if it
// started to.
//
// Neither is a Content-Security-Policy, and neither replaces one.
