'use strict';

// T-0522 (C-09, the Attention UX v0.2 independent acceptance pass).
//
// tests/ui-xss.test.js carries the always-on scan the track's section 8 names as
// the guard that has to keep passing: "every `${...}` in an HTML-producing
// template literal of ui/index.html is a safe form or is named in ALLOWED with
// its reason". That claim was taken at its word by six cards. This file asks
// what it actually covers, and closes the one place where it covers less than
// it says.
//
// TWO PROPERTIES, and they are different questions:
//
//   1. REACH INTO WHAT IT SCANS. For every hole the scan does read and vouches
//      for because of an esc(), unwrapping that one esc() must make the scan
//      report it. Measured over the whole file rather than argued: 214 of 214
//      on 2026-09-07. Without this, a change to tests/helpers/template-scan.js
//      that stopped the scanner seeing into some shape would leave ui-xss.test.js
//      green over a hole it no longer reads - which is exactly what T-0533 was
//      (stripProse() could not see into a template literal) and what T-0527 was
//      (the dead-key guard was blind to two key families). Both were green while
//      wrong.
//
//   2. WHAT IT DOES NOT SCAN AT ALL. htmlHoles() decides a template is markup by
//      looking for a tag in the template's OWN literal text (TAG_RE). A markup
//      fragment that is an attribute and nothing else -
//
//          const hint = status === 'cancelled' ? ` title="${esc(t('...'))}"` : '';
//
//      - carries no tag of its own, is skipped entirely, and is then
//      concatenated into a tag by its caller. ui/index.html has THREE of these
//      today (measured below, not assumed), and all three escape their value. A
//      fourth written with a raw one would pass the always-on scan in silence.
//
// The second is the defect this file repairs. It is repaired HERE rather than in
// tests/helpers/template-scan.js because widening TAG_RE would change what every
// other caller of that helper sees, and this pass is meant to judge the suite
// rather than to redesign it.
//
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { htmlHoles, templates, TAG_RE } = require('./helpers/template-scan.js');
const { loadUiScript, loadHtml, createSandbox, runInSandbox } = require('./helpers/ui-harness.js');

const UI_SRC = loadUiScript();
// The scanner reads the extracted script; a reader opens the HTML file.
const SCRIPT_LINE_OFFSET = loadHtml().slice(0, loadHtml().indexOf(UI_SRC)).split('\n').length - 1;
const fileLine = (scriptLine) => scriptLine + SCRIPT_LINE_OFFSET;

// The scan's own vocabulary for "this output cannot carry markup", copied from
// tests/ui-xss.test.js. Copied and not imported because that file is a test and
// exports nothing; the copy is checked against the real scan by the sweep below,
// which fails if the two ever disagree about a hole in the shipped file.
const SAFE_CALLS = [/^esc\(/, /^md\(/, /^t\(/, /^xmlEscape\(/, /^[A-Za-z_$][\w$]*Html\(/];
const LITERAL_RE = /^(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")$/;

/**
 * Safe only when the whole expression IS one literal or one safe call - the
 * call's own parenthesis has to close at the very end.
 *
 * ui-xss.test.js can afford a prefix match because outputsOf() has already split
 * the expression on its `+` chains and its ternaries and hands this judgement
 * one output at a time. Nothing here splits, so a prefix match would read
 * `t('k') + task.title` as safe on the strength of its first three characters.
 * That is not hypothetical: it is what the first version of this file did, and
 * the proof below - un-escaping one of the page's own attribute fragments -
 * came back clean because of it.
 *
 * The cost is over-reporting a compound expression that happens to be safe. That
 * is the right way round for a guard whose whole subject is a hole nobody has
 * looked at: a compound one gets looked at.
 */
function looksSafe(expr) {
  const e = expr.trim();
  if (LITERAL_RE.test(e)) return true;
  const call = SAFE_CALLS.find((re) => re.test(e));
  if (!call) return false;
  const open = e.indexOf('(');
  let depth = 0;
  for (let i = open; i < e.length; i++) {
    if (e[i] === '(') depth++;
    else if (e[i] === ')') {
      depth--;
      if (depth === 0) return i === e.length - 1;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 1. reach into what the scan already reads
// ---------------------------------------------------------------------------

/** The offset of the `)` closing the `(` at `open`, or -1. */
function matchingParen(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Every `esc(X)` in `src` unwrapped to `(X)`, one at a time, reporting only
 * those whose unwrapping CHANGED a hole the scan reads - an esc() in a
 * textContent assignment changes nothing there and is not this test's subject.
 *
 * The replacement keeps the same length (four spaces for the four letters of
 * `esc(`... minus the paren it keeps) so a mutant's holes stay on their own
 * lines, which is what makes the report readable when one is found.
 *
 * Compared as a MULTISET of expressions rather than by line: a hole that spans
 * two lines is reported on the line its `${` opens, and matching on that line
 * mis-attributed three of these on the first run of this measurement.
 */
function sweepEscUnwrapping(src) {
  const base = new Map();
  for (const hole of htmlHoles(src)) base.set(hole.expr, (base.get(hole.expr) || 0) + 1);

  const swept = [];
  const unreported = [];
  for (let i = 0; i < src.length; i++) {
    if (!src.startsWith('esc(', i)) continue;
    // xmlEscape( and any other name ending in esc(
    if (i > 0 && /[\w$.]/.test(src[i - 1])) continue;
    const close = matchingParen(src, i + 3);
    if (close < 0) continue;
    const mutant = `${src.slice(0, i)}    (${src.slice(i + 4, close)})${src.slice(close + 1)}`;
    let after;
    try {
      after = htmlHoles(mutant).map((h) => h.expr);
    } catch {
      // A mutant the scanner cannot parse is not evidence either way; the
      // shipped file parses, which is what the other tests here rest on.
      continue;
    }
    const counted = new Map();
    for (const e of after) counted.set(e, (counted.get(e) || 0) + 1);
    const appeared = after.filter((e) => (counted.get(e) || 0) > (base.get(e) || 0));
    if (!appeared.length) continue; // this esc() is not inside a hole the scan reads
    const line = src.slice(0, i).split('\n').length;
    swept.push(line);
    if (appeared.every((e) => looksSafe(e))) unreported.push({ line, appeared });
  }
  return { swept, unreported };
}

describe('the always-on markup scan reaches every escaped hole it vouches for (T-0522)', () => {
  const sweep = sweepEscUnwrapping(UI_SRC);

  it('unwrapping any one esc() inside a scanned hole makes the scan report that hole', () => {
    assert.deepStrictEqual(
      sweep.unreported.map((u) => `ui/index.html:${fileLine(u.line)}  ${u.appeared.join(' | ')}`),
      [],
      'these holes are vouched for by an esc() that the scan cannot see it losing, so a raw value ' +
        'written there would not be reported. One legitimate reason to land here: an esc() nested ' +
        'inside another vouched call, whose own template this scan reads separately - judge it and ' +
        'say so rather than deleting the case'
    );
  });

  it('and the sweep is not vacuous: it really covers the file it claims to', () => {
    // 214 on 2026-09-07 at main = 9cec46b. The floor is well below that so that
    // ordinary editing does not fail this, while deleting the attention surface
    // - or a scanner change that stopped finding these holes at all - would.
    assert.ok(
      sweep.swept.length >= 150,
      `only ${sweep.swept.length} esc() calls sit inside a hole the scan reads; the sweep above ` +
        'is measuring almost nothing'
    );
    // Every region of the page, not one dense corner of it: the attention
    // surface is the last third of the file and is what this track rebuilt.
    const last = Math.max(...sweep.swept);
    const first = Math.min(...sweep.swept);
    assert.ok(last - first > 2000, `the swept holes span only lines ${first}-${last} of the script`);
  });
});

// ---------------------------------------------------------------------------
// 2. the markup fragments the scan does not read at all
// ---------------------------------------------------------------------------

// A template whose own text is an ATTRIBUTE and no tag: ` title="${v}"`,
// ` id="${v}"`, ` placeholder="${v}">`. It is markup by destination - its caller
// concatenates it into a tag - and TAG_RE cannot know that, because there is no
// tag in it to find.
//
// Matched on `="` / `='` / a trailing `=`, which is what tells these from the
// other tagless templates in the file. Those others are values on their way to a
// DOM API rather than to innerHTML, and are listed in the test below so the
// distinction is a measurement and not a claim.
const ATTRIBUTE_FRAGMENT_RE = /[\w-]\s*=\s*["']|[\w-]=$/;

function attributeFragments(src) {
  const out = [];
  for (const tpl of templates(src)) {
    const text = tpl.chunks.join('');
    if (TAG_RE.test(text)) continue; // the scan already reads this one
    if (!tpl.holes.length) continue;
    if (!ATTRIBUTE_FRAGMENT_RE.test(text)) continue;
    out.push({
      line: src.slice(0, tpl.start).split('\n').length,
      text,
      holes: tpl.holes.map((h) => h.text.replace(/\s+/g, ' ').trim()),
    });
  }
  return out;
}

describe('a markup fragment carrying no tag of its own is judged too (T-0522)', () => {
  const fragments = attributeFragments(UI_SRC);

  it('every attribute fragment in the page escapes what it interpolates', () => {
    const raw = [];
    for (const frag of fragments) {
      for (const expr of frag.holes) {
        if (!looksSafe(expr)) raw.push(`ui/index.html:${fileLine(frag.line)}  \${${expr}}  in  ${JSON.stringify(frag.text)}`);
      }
    }
    assert.deepStrictEqual(
      raw,
      [],
      'This template builds an attribute and carries no tag of its own, so TAG_RE skips it and ' +
        "tests/ui-xss.test.js never sees the hole. Wrap the value in esc()."
    );
  });

  it('and the page really has some, so the check above is not looking at an empty list', () => {
    // Three on 2026-09-07 at main = 9cec46b: the dep-link title, and the label
    // input's id and placeholder. Named by their text rather than their line so
    // the assertion survives an edit above them.
    const texts = fragments.map((f) => f.text.replace(/\s+/g, ' ').trim()).sort();
    assert.ok(fragments.length >= 3, `expected the page's attribute fragments; saw ${fragments.length}`);
    assert.deepStrictEqual(texts, ['id=""', 'placeholder="">', 'title=""']);
  });

  it('the always-on scan does NOT see these, which is why this check exists', () => {
    // The premise of the whole section, asserted rather than assumed: if
    // htmlHoles() started reading attribute fragments, the two tests above would
    // be a second copy of a check ui-xss.test.js already makes, and this line is
    // what would say so.
    for (const frag of fragments) {
      const seen = htmlHoles(frag.text).length;
      assert.strictEqual(seen, 0, `htmlHoles() now reads ${JSON.stringify(frag.text)}; fold this file into ui-xss.test.js`);
    }
  });

  it('a raw value written into an attribute fragment is reported here and by nothing else', () => {
    // The proof that this guard fails against the mistake it guards. Both
    // halves matter: the scan reports nothing, and this check reports one.
    const mistakes = [
      'const hint = flag ? ` title="${badge.tooltip}"` : "";',
      "const idAttr = id ? ` id='${task.id}'` : '';",
      'const attr = ` data-ref="${item.item_id}"`;',
      'const partial = ` aria-label="${tFill("k", { branch: state.branch })}"`;',
    ];
    for (const src of mistakes) {
      assert.strictEqual(htmlHoles(src).length, 0, `the always-on scan already catches this, so the case is stale: ${src}`);
      const found = attributeFragments(src);
      assert.strictEqual(found.length, 1, `not recognised as an attribute fragment: ${src}`);
      assert.ok(found[0].holes.some((e) => !looksSafe(e)), `raw value not reported: ${src}`);
    }
  });

  it('and an escaped one is not reported, so the rule is not simply "fail on every fragment"', () => {
    const fine = [
      'const hint = flag ? ` title="${esc(badge.tooltip)}"` : "";',
      'const attr = ` id="${esc(inputId)}"`;',
      "const attr = ` placeholder='${t('labels_add_placeholder')}'`;",
    ];
    for (const src of fine) {
      const found = attributeFragments(src);
      assert.strictEqual(found.length, 1, `not recognised as an attribute fragment: ${src}`);
      assert.ok(found[0].holes.every((e) => looksSafe(e)), `wrongly reported: ${src}`);
    }
  });

  it('a tagless template that is not markup at all is left alone', () => {
    // The other five tagless templates with holes in ui/index.html, by shape.
    // Each is a VALUE on its way to a DOM API - a title property, an aria-label,
    // textContent, a download filename, an alert() - where the browser does no
    // markup parsing, so an unescaped value there is not an injection. Measured
    // on 2026-09-07 by following each one to its destination; the two that do
    // reach innerHTML (the blocked-task tooltip) are escaped at the sink, in
    // `title="${esc(badge.tooltip)}"`.
    const notMarkup = [
      'const tip = entries.map((e) => `${e.id} — ${e.title}`).join("\\n");',
      'const detail = data.detail ? ` (${String(data.detail)})` : "";',
      'const needs = news ? `, ${news}` : "";',
      'btn.textContent = `${t("filter_labels")} (${labelFilter.size}) ▾`;',
      'a.download = `briefboard-tasks-${dateStr}.xlsx`;',
    ];
    for (const src of notMarkup) {
      assert.deepStrictEqual(attributeFragments(src), [], `wrongly treated as markup: ${src}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. two loads of the item store at once
// ---------------------------------------------------------------------------

// loadAttention() takes a sequence number and drops its own answer when a later
// call has started since:
//
//     const seq = ++attentionLoadSeq;
//     ...
//     if (seq !== attentionLoadSeq) return;
//
// Two things start a load - entering the view, and a `changed` frame - and since
// T-0536 a decision recorded in another window produces the second while a
// person is doing the first. Nothing in the suite exercised the overlap
// (measured on 2026-09-07: no test file mentions attentionLoadSeq), so the guard
// was carried by reading alone. What it prevents is the older answer landing
// last and putting a stale inbox on screen.
const SEQ_GUARD = 'if (seq !== attentionLoadSeq) return;';

/** One item, shaped the way server/items.js hands one over. */
function wireItem(id) {
  return {
    item_id: id,
    subject_id: id,
    producer: 'p',
    statement: 's',
    received: '',
    current: true,
    evidence: [],
    context: {},
    context_residual: [],
    foreign: [],
    raw: {},
    subject_ambiguous: false,
    attention: {
      declared: true,
      source_label: '',
      category: 'needs-decision',
      group: 'NEEDS_DECISION',
      why: '',
      change: '',
      recommendation: '',
      confidence: '',
      uncertainty: [],
      limitations: [],
      responses: [],
    },
  };
}

/**
 * Runs `snippet` against `src` with a fetch that HOLDS the first read of the
 * item store open until the test lets it answer. No timer and no sleep: the
 * order is decided, not hoped for, so the test says the same thing on a busy
 * machine as on an idle one.
 *
 * The held read is the page's OWN start-up load, which is the overlap as it
 * really happens - a second load (a `changed` frame, or entering the view)
 * starts while the first is still out. An earlier draft armed the stub on a call
 * counter instead and gave the slow answer to that start-up read without meaning
 * to, so both of the test's own calls got the fast one and the answer was the
 * newer item with or without the guard. The proof below is what caught it.
 */
function withOverlappingLoads(src, snippet) {
  let reads = 0;
  let releaseFirst = null;
  const answer = (body) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });
  const sandbox = createSandbox({
    // Named `fetch` so tests/suite-hygiene.test.js reads it as the declaration
    // it is rather than as this file calling the unbounded global: nothing here
    // makes a request, and there is no deadline to give a function that answers
    // from an object literal.
    fetch: function fetch(url) {
      if (!String(url).startsWith('/api/item')) return Promise.resolve(answer({ decisions: [], unreadable: 0 }));
      if (++reads === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve(answer({ items: [wireItem('OLD')], unreadable: 0 }));
        });
      }
      return Promise.resolve(answer({ items: [wireItem('NEW')], unreadable: 0 }));
    },
  });
  sandbox.__c09Release = () => releaseFirst && releaseFirst();
  return runInSandbox(src, sandbox, snippet);
}

// `true` is countOnly - the TASKS path, which is where the overlap actually
// happens: the nav count is what a `changed` frame reloads while the person is
// still on the task board.
//
// The drain is `await null` and not a sleep. It hands the microtask queue back
// enough turns for the released read to run through Promise.all, .json() and its
// assignments - a bounded chain of a handful of ticks, so twenty is a ceiling
// rather than a wait.
const OVERLAP = `(async function () {
  var second = loadAttention(true);
  await second;
  __c09Release();
  for (var i = 0; i < 20; i++) await null;
  return externalItemsCache.map(function (i) { return i.item_id; }).join(',');
})()`;

describe('an item-store read that is overtaken does not land last (T-0522)', () => {
  it('the newer answer is the one the inbox keeps', async () => {
    const kept = await withOverlappingLoads(UI_SRC, OVERLAP);
    assert.strictEqual(kept, 'NEW', 'the older read landed last and put a stale inbox on screen');
  });

  it('and without the sequence guard the stale answer wins, so the case is real', async () => {
    // The proof, on a copy in memory. Without it the test above would also pass
    // against a page carrying no guard at all that happened to resolve in a
    // helpful order.
    assert.ok(UI_SRC.includes(SEQ_GUARD), 'loadAttention() no longer carries the sequence guard this test is about');
    const kept = await withOverlappingLoads(UI_SRC.replace(SEQ_GUARD, ''), OVERLAP);
    assert.strictEqual(kept, 'OLD', 'removing the guard changed nothing, so the test above proves nothing');
  });
});
