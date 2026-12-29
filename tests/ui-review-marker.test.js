'use strict';

// The review marker on a card in Review (T-0419): what the board draws about a
// card's per-criterion review record (T-0384), which until now was readable
// only through `node tools/task.mjs review-record`.
//
// What the marker is FOR is the absence, so that is what most of this file is
// about: a card with no record at all, criteria that carry no row, verdicts
// resting on no evidence, and rows gone stale under a brief edited after they
// were written. It draws no verdict anywhere, and the assertions below fail if
// one ever appears.
//
// The stale state gets its own section. It is the one state that reads as a
// verdict if it is drawn like one, which is exactly what the hash in a row
// exists to prevent (T-0384), so it is asserted twice: the marker's words carry
// no verdict, and the chip is not drawn like the chips beside it.
//
// Same mechanics as tests/ui-client.test.js: the shared harness runs the real
// ui/index.html script in a Node `vm` against a fake DOM.
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadHtml, loadUiScript, createSandbox, runInSandbox } = require('./helpers/ui-harness.js');
const { stripProse } = require('./helpers/js-source.js');
// The vocabulary the page must never write, taken from the file that defines it
// rather than copied here (T-0401's rule): a fourth verdict added there is
// covered by these assertions on the day it is added.
const { REVIEW_VERDICTS } = require('../server/parser.js');

const UI_SRC = loadUiScript();

function run(extraCode) {
  const sandbox = createSandbox();
  const raw = runInSandbox(UI_SRC, sandbox, extraCode);
  return raw && typeof raw === 'object' ? JSON.parse(JSON.stringify(raw)) : raw;
}

// The `review` summary the server sends beside a card in `review`, with every
// count at zero unless the scenario says otherwise — so each test names only
// what it is about.
function summary(over) {
  return {
    records: 0,
    rows: 0,
    unreadable: 0,
    criteria: 0,
    covered: 0,
    stale: 0,
    uncovered: 0,
    unevidenced: 0,
    briefsUnread: 0,
    unattached: 0,
    ...over,
  };
}

function task(id, review, over) {
  return {
    id,
    type: 'feature',
    status: 'review',
    priority: 'Major',
    created: '2026-01-01',
    closed: '',
    briefs: ['ONE-01'],
    depends: [],
    blockedBy: [],
    awaitingAnswer: false,
    title: 'Submitted',
    description: '',
    ...(review ? { review } : {}),
    ...over,
  };
}

/** The rendered markup of each card, keyed by id, after one render(). */
function cardsFor(list, extra) {
  return run(`(function () {
    tasks = ${JSON.stringify(list)};
    typeFilter = 'all'; searchQuery = ''; priorityFilter = new Set(); lang = 'en';
    ${extra || ''}
    render();
    var out = {};
    ['review', 'in_progress'].forEach(function (col) {
      (scrollContainers[col] ? scrollContainers[col].children : []).forEach(function (c) {
        out[c.dataset.id] = c.innerHTML;
      });
    });
    return out;
  })()`);
}

// =====================================================================
// what the marker says
// =====================================================================

describe('the review marker draws the absence (T-0419)', () => {
  it('a card with no record, a partly reviewed one and a fully reviewed one all differ', () => {
    const cards = cardsFor([
      task('T-0001', summary({ criteria: 3 })),
      task('T-0002', summary({ records: 1, rows: 2, criteria: 3, covered: 2, uncovered: 1 })),
      task('T-0003', summary({ records: 1, rows: 3, criteria: 3, covered: 3 })),
    ]);
    assert.ok(cards['T-0001'].includes('review-none'), 'a card with no record must say so');
    assert.ok(cards['T-0001'].includes('no review record'));
    assert.ok(cards['T-0002'].includes('reviewed 2/3'));
    assert.ok(cards['T-0003'].includes('reviewed 3/3'));
    // The three states are three different drawings, which is the criterion:
    // "no record" must not look like "all reviewed", nor like "some".
    assert.ok(!cards['T-0002'].includes('review-none'));
    assert.ok(!cards['T-0003'].includes('review-none'));
    assert.notStrictEqual(cards['T-0002'], cards['T-0003']);
  });

  it('the count is the server\'s, not one the page adds up itself', () => {
    // 9 criteria, 3 of them reviewed: the page prints what it was sent. Nothing
    // here recomputes coverage, and it could not — the criteria live in
    // doc/brief/*.md and telling a stale row from a current one is a sha256.
    const cards = cardsFor([task('T-0001', summary({ records: 1, rows: 3, criteria: 9, covered: 3, uncovered: 6 }))]);
    assert.ok(cards['T-0001'].includes('reviewed 3/9'));
  });

  it('a verdict resting on no evidence is said out loud', () => {
    const cards = cardsFor([
      task('T-0001', summary({ records: 1, rows: 3, criteria: 3, covered: 3, unevidenced: 2 })),
    ]);
    assert.ok(cards['T-0001'].includes('2 without evidence'));
    // And it does not replace the coverage: a card can be fully covered and
    // rest on nothing, which is precisely the pair worth seeing together.
    assert.ok(cards['T-0001'].includes('reviewed 3/3'));
  });

  it('a brief whose criteria cannot be read refuses to print a fraction', () => {
    // Fail closed. Counting only the briefs that happened to be readable would
    // print a denominator that is short by an unknown number of criteria, and
    // "3/3" on a card whose second brief is missing is the one wrong answer
    // nobody looking at the marker could detect.
    const cards = cardsFor([
      task('T-0001', summary({ records: 1, rows: 1, criteria: 3, covered: 3, briefsUnread: 1 })),
    ]);
    assert.ok(cards['T-0001'].includes('coverage unknown'));
    assert.ok(!cards['T-0001'].includes('reviewed 3/3'), 'a fraction was printed over an unknown denominator');
  });

  it('rows that address no criterion the briefs still have are counted, not dropped', () => {
    const cards = cardsFor([
      task('T-0001', summary({ records: 1, rows: 4, criteria: 3, covered: 3, unattached: 1, unreadable: 1 })),
    ]);
    assert.ok(cards['T-0001'].includes('2 unplaced'), 'an unattached row and an unreadable block are both unplaced');
  });

  it('no record at all is reported even when a brief is unreadable too', () => {
    // Nothing was recorded, which is true whatever the briefs turned out to
    // say, and it is the more useful of the two facts.
    const cards = cardsFor([task('T-0001', summary({ briefsUnread: 1 }))]);
    assert.ok(cards['T-0001'].includes('no review record'));
  });

  it('a card the server sent no summary for is drawn exactly as before', () => {
    const cards = cardsFor([
      task('T-0001', null, { status: 'in_progress' }),
      task('T-0002', null),
    ]);
    assert.ok(!cards['T-0001'].includes('review-flag'), 'a card outside review gained a marker');
    assert.ok(!cards['T-0002'].includes('review-flag'));
  });

  it('a card with nothing to review against draws nothing', () => {
    // No criteria, no rows, no unreadable brief: there is no record to demand.
    // "no review record" here would be a complaint about the absence of a
    // record of nothing.
    const cards = cardsFor([task('T-0001', summary({}), { briefs: [] })]);
    assert.ok(!cards['T-0001'].includes('review-flag'));
  });

  it('the marker follows the UI language', () => {
    const cards = cardsFor([task('T-0001', summary({ criteria: 3 }))], "lang = 'ru';");
    assert.ok(cards['T-0001'].includes('нет записи ревью'));
    assert.ok(!cards['T-0001'].includes('no review record'));
  });

  it('every string exists in all three languages and none of them is the English one', () => {
    const keys = [
      'review_none',
      'review_none_hint',
      'review_cover_hint',
      'review_stale',
      'review_stale_hint',
      'review_noev',
      'review_unknown',
      'review_unknown_hint',
      'review_unplaced',
      'review_unplaced_hint',
    ];
    const out = run(`(function () {
      var keys = ${JSON.stringify(keys)};
      var out = {};
      ['en', 'ru', 'ja'].forEach(function (l) {
        lang = l;
        out[l] = keys.map(function (k) { return t(k); });
        out[l].push(tFill('review_cover', { covered: 1, criteria: 2 }));
      });
      return out;
    })()`);
    for (const [i, key] of [...keys, 'review_cover'].entries()) {
      for (const l of ['ru', 'ja']) {
        assert.ok(out[l][i], `${key} is missing in ${l}`);
        assert.notStrictEqual(out[l][i], out.en[i], `${key} (${l}) is the English string`);
      }
    }
    assert.ok(out.en[keys.indexOf('review_cover_hint')].includes('review-record'), 'the hint must name the command that prints the record');
  });

  // The board repaints a card from a signature. Writing a row moves only the
  // description — which is not in that signature — and a brief edited under a
  // written row moves nothing in the task at all: the whole change is in this
  // derived field. Left out, the marker would wait for a page reload, which is
  // the mistake T-0083, T-0087, T-0343 and T-0344 each made once.
  it('it is part of cardSig, so a record written while the board is open repaints the card', () => {
    const out = run(`(function () {
      tasks = ${JSON.stringify([task('T-0001', summary({ records: 1, rows: 1, criteria: 3, covered: 1, uncovered: 2 }))])};
      typeFilter = 'all'; searchQuery = ''; priorityFilter = new Set(); lang = 'en';
      render();
      var before = scrollContainers['review'].children[0].innerHTML;
      tasks[0].review.covered = 3;
      tasks[0].review.uncovered = 0;
      render();
      var after = scrollContainers['review'].children[0].innerHTML;
      return { before: before, after: after };
    })()`);
    assert.ok(out.before.includes('reviewed 1/3'));
    assert.ok(out.after.includes('reviewed 3/3'), 'the card kept the old marker after the record grew');
  });
});

// =====================================================================
// the stale row, which is the one state that must not read as a verdict
// =====================================================================

describe('a stale row cannot be read as a verdict (T-0419)', () => {
  const STALE = task('T-0001', summary({ records: 1, rows: 3, criteria: 3, covered: 2, stale: 1 }));

  it('it is said, and it is not counted as reviewed', () => {
    const cards = cardsFor([STALE]);
    assert.ok(cards['T-0001'].includes('1 stale'));
    // The row exists and its criterion is NOT among the reviewed ones: 2 of 3,
    // never 3 of 3. This is the count the CLI withholds a verdict for.
    assert.ok(cards['T-0001'].includes('reviewed 2/3'), 'a stale criterion was counted as reviewed');
  });

  it('the marker carries no verdict word, in any language', () => {
    for (const lang of ['en', 'ru', 'ja']) {
      const cards = cardsFor([STALE], `lang = '${lang}';`);
      for (const verdict of REVIEW_VERDICTS) {
        assert.ok(
          !cards['T-0001'].includes(verdict),
          `the card printed the verdict ${verdict}, which a stale row has none of`
        );
      }
    }
  });

  // The drawing, not only the words. A chip that differs from the ordinary one
  // by its text alone is read as one of them at 10px, which is the failure this
  // is here to catch — so the rule is: the stale chip is FILLED, and no other
  // chip in the family is.
  //
  // Written over a stylesheet handed in, so the guard can be proved on one that
  // makes the mistake instead of only on the one that does not.
  function staleIsDrawnLikeTheOthers(css) {
    const rule = (selector) => {
      const m = css.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}'));
      return m ? m[1] : null;
    };
    const base = rule('.review-flag');
    const stale = rule('.review-flag.review-stale');
    if (base === null) return true; // no family at all: nothing is distinguished
    if (stale === null) return true; // no rule of its own: it is drawn as the base chip
    const filled = (body) => /(^|;)\s*background(-color)?\s*:/.test(body);
    return !filled(stale) || filled(base);
  }

  it('the stale chip is filled and the ordinary chip is not', () => {
    const css = loadHtml().match(/<style>([\s\S]*?)<\/style>/)[1];
    assert.strictEqual(
      staleIsDrawnLikeTheOthers(css),
      false,
      'the stale chip is drawn like the chips beside it, so it reads as one of them'
    );
  });

  it('and the guard fails on the drawings that would make it read as a verdict', () => {
    const ordinary = '.review-flag { color: var(--muted); border: 1px solid var(--border); }';
    const mistakes = [
      // no rule of its own: the stale chip IS the ordinary chip plus a word
      ordinary,
      // a hue and nothing else: still the same outline chip as the ones beside it
      ordinary + ' .review-flag.review-stale { color: var(--prio-critical); }',
      // everything filled, so the fill distinguishes nothing
      '.review-flag { background: var(--surface); } .review-flag.review-stale { background: var(--prio-critical); }',
    ];
    for (const css of mistakes) {
      assert.strictEqual(staleIsDrawnLikeTheOthers(css), true, `not caught:\n${css}`);
    }
    assert.strictEqual(
      staleIsDrawnLikeTheOthers(
        ordinary + ' .review-flag.review-stale { color: var(--chip-ink); background: var(--prio-critical); }'
      ),
      false,
      'the shape the board actually uses was rejected'
    );
  });
});

// =====================================================================
// nothing on the board writes a row
// =====================================================================

// T-0384's guarantee is that `tools/task.mjs review-record` is the record's only
// writer, and tests/review-record.test.js asserts that on that side. This card
// is a reading, so the same guarantee has to hold on this side: a control that
// set a verdict would need a verdict to send and an endpoint to send it to, and
// the board has neither.
describe('nothing in the UI writes a review row (T-0419)', () => {
  const CODE = stripProse(UI_SRC);

  function writesARow(src) {
    const code = stripProse(src);
    const found = [];
    for (const verdict of REVIEW_VERDICTS) {
      if (code.includes(verdict)) found.push(verdict);
    }
    // Any request whose path names the record. The board's own review SESSION
    // (T-0122) is /api/task/<id>/review and is not this: it starts an agent and
    // writes no row.
    for (const m of code.matchAll(/fetch\(([^)]*)\)/g)) {
      if (/review-record|review_record|\/record/.test(m[1])) found.push(m[1].trim());
    }
    return found;
  }

  it('the page holds no verdict word and asks for no record endpoint', () => {
    assert.deepStrictEqual(writesARow(UI_SRC), []);
  });

  it('the scan is not vacuous: it catches both halves of a write', () => {
    for (const src of [
      "const v = 'satisfied';",
      "const v = 'insufficient-evidence';",
      "await fetch('/api/task/' + id + '/review-record', { method: 'POST' });",
    ]) {
      assert.strictEqual(writesARow(src).length, 1, `not caught: ${src}`);
    }
    // And it leaves the review session alone, which is a different button.
    assert.deepStrictEqual(writesARow("await fetch('/api/task/' + id + '/review', { method: 'POST' });"), []);
  });

  it('the page never sends a verdict, whatever a card carries', () => {
    // The behavioural half: render every state this marker can draw and assert
    // that not one request went out because of it.
    const calls = run(`(function () {
      tasks = ${JSON.stringify([
        task('T-0001', summary({ criteria: 3 })),
        task('T-0002', summary({ records: 1, rows: 3, criteria: 3, covered: 2, stale: 1, unevidenced: 1 })),
      ])};
      typeFilter = 'all'; searchQuery = ''; priorityFilter = new Set(); lang = 'en';
      var seen = [];
      fetch = function (url, init) {
        seen.push(String(url) + ' ' + JSON.stringify(init || {}));
        return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({}); } });
      };
      render();
      return seen;
    })()`);
    assert.deepStrictEqual(calls, []);
  });
});
