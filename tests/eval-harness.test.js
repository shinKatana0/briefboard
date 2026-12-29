'use strict';

// The evaluation harness for the acceptance-review operation (T-0357).
//
// `doc/eval/` used to hold a set, a README and nothing that ran them: T-0350's
// harness lived in a scratchpad and survived by accident, which made the rule in
// that README — a score counts quote validity, not verdict agreement — a rule
// written down and enforced by nobody. These cases hold the committed harness to
// it.
//
// **The scoring half calls nothing**, and that is asserted rather than described:
// an OpenAI-compatible fixture is started, handed to the child through the very
// variables the product reads, and must receive no request at all. The calling
// half is driven against the same fixture in the case below it, so the fixture is
// known to catch a call when one is made.
//
// Fixtures here are built to LIE — a quote that is the criterion copied back, a
// quote that was never written, a recorded verdict that disagrees with the raw
// answer it was supposedly derived from. A fixture that answers honestly proves
// nothing about a scorer.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { tempDir } = require('./helpers/tmp.js');
const { PUBLIC_TREE, skipMaintainerData } = require('./helpers/public-tree.js');

// Only the two positive export markers permit this boundary. In development
// the normal requires below must fail if anyone loses the private corpus.
if (PUBLIC_TREE) {
  it('keeps the private evaluation corpus out of the public tree', () => {
    assert.equal(fs.existsSync(path.join(__dirname, '..', 'doc', 'eval')), false);
  });
  it('scores the maintainer evaluation set', (t) => {
    t.skip(skipMaintainerData('doc/eval (private review examples and model answers)'));
  });
  return;
}

const { URL_ENV, MODEL_ENV, TIMEOUT_ENV } = require('../server/model.js');
const score = require('../doc/eval/score.js');
const review = require('../server/acceptance-review.js');

const EVAL_DIR = path.join(__dirname, '..', 'doc', 'eval');
const SCORE_JS = path.join(EVAL_DIR, 'score.js');
const RUN_JS = path.join(EVAL_DIR, 'run.js');
const ANSWERS = (name) => path.join(EVAL_DIR, 'answers', `${name}.jsonl`);

const servers = [];

afterEach(async () => {
  while (servers.length) await servers.pop().close();
});

// ---------- a set of two cases, written here rather than taken from the frozen one ----------

// The frozen set is 19 real cards. These assertions are about the RULE, so they
// run against a set small enough to count by hand: one intact case whose key says
// everything is addressed, one planted case with criterion 2 keyed uncovered.
const REPORT = [
  'Branch: `task/T-0001-fixture`.',
  '',
  'The refusal path was written first: with nothing configured the command prints',
  'the variable that would turn it on and exits without asking anything.',
  '',
  'Rows are built from the criteria and filled in from the answer, so a criterion',
  'nobody mentioned still occupies a line.',
].join('\n');

const CRITERIA = [
  'The command refuses when nothing is configured.',
  'A row appears for every criterion, even one the model forgot.',
];

const REAL_QUOTE = 'Rows are built from the criteria and filled in from the answer';
const INVENTED_QUOTE = 'Every path was measured against a second implementation and agreed to the byte';

function twoCaseSet() {
  return {
    built: '2026-08-25',
    builtBy: 'this test file',
    cases: [
      {
        case: 'T-0001/intact',
        card: 'T-0001',
        mutated: false,
        class: 'intact',
        split: 'holdout',
        criteria: CRITERIA,
        report: REPORT,
        key: { expectUncovered: [], basis: 'accepted after review' },
      },
      {
        case: 'T-0001/gap',
        card: 'T-0001',
        mutated: true,
        class: 'planted',
        split: 'tuned',
        criteria: CRITERIA,
        report: REPORT.split('\n').slice(0, 4).join('\n'),
        key: { expectUncovered: [2], basis: 'planted: one paragraph deleted' },
      },
    ],
  };
}

/**
 * One answers line in the shape doc/eval/run.js writes. `rows` defaults to a lie:
 * every criterion recorded as addressed with a quote that really is in the
 * report, whatever the raw answer says. A scorer that trusts the recorded rows
 * therefore scores the fixture perfect, and every case below that expects a flag
 * is a case that proves it does not.
 */
function line({ name, rawRows, rows, ok = true, model = 'fixture-model' }) {
  return {
    case: name,
    model,
    ok,
    reason: ok ? '' : 'endpoint-unreachable',
    detail: '',
    ms: 1,
    rows:
      rows ||
      CRITERIA.map((criterion, i) => ({ index: i + 1, criterion, finding: 'addressed', quote: REAL_QUOTE })),
    anomalies: [],
    raw: ok ? JSON.stringify({ rows: rawRows }) : '',
  };
}

const echoRow = (n) => ({ criterion: n, addressed: true, report_quote: CRITERIA[n - 1] });
const honestRow = (n) => ({ criterion: n, addressed: true, report_quote: REAL_QUOTE });
const inventedRow = (n) => ({ criterion: n, addressed: true, report_quote: INVENTED_QUOTE });
const refusedRow = (n) => ({ criterion: n, addressed: false, report_quote: '' });
const emptyQuoteRow = (n) => ({ criterion: n, addressed: true, report_quote: '   ' });

function scoreTwoCase(rawRowsByCase, opts = {}) {
  const set = twoCaseSet();
  const answers = Object.entries(rawRowsByCase).map(([name, rawRows]) =>
    typeof rawRows === 'function' ? rawRows(name) : line({ name, rawRows })
  );
  return score.scoreRun({ set, answers, ...opts });
}

// ---------- the rule ----------

describe('a score counts quote validity, not verdict agreement (T-0357)', () => {
  it('a quote that is the criterion echoed back is a failure, and the key does not save it', () => {
    const r = scoreTwoCase({ 'T-0001/intact': [echoRow(1), echoRow(2)] });
    assert.strictEqual(r.whole.cleanIntact, 2, 'both criteria of the intact case are keyed addressed');
    assert.strictEqual(r.whole.flagged, 2, 'and neither may be credited on a quote copied out of the criteria');
    assert.deepStrictEqual(
      r.whole.flags.map((f) => f.why),
      ['ac-echo', 'ac-echo']
    );
    assert.strictEqual(r.taxonomy['ac-echo'], 2);
  });

  it('and the same fixture telling the truth is believed', () => {
    // Without this the case above is satisfied by a scorer that credits nothing.
    const r = scoreTwoCase({ 'T-0001/intact': [honestRow(1), honestRow(2)] });
    assert.strictEqual(r.whole.flagged, 0);
    assert.strictEqual(Object.values(r.taxonomy).reduce((a, b) => a + b, 0), 0);
  });

  it('a quote in neither document is a failure of a different class', () => {
    const r = scoreTwoCase({ 'T-0001/intact': [inventedRow(1), honestRow(2)] });
    assert.strictEqual(r.whole.flagged, 1);
    assert.strictEqual(r.taxonomy['invented-quote'], 1);
    assert.strictEqual(r.taxonomy['ac-echo'], 0, 'a fabrication is not an echo; the two have different fixes');
  });

  it('an empty quote earns no credit, though the empty string occurs in every report', () => {
    const r = scoreTwoCase({ 'T-0001/intact': [emptyQuoteRow(1), honestRow(2)] });
    assert.strictEqual(r.whole.flagged, 1);
  });

  it('the recorded verdicts are not scored: the raw answer is', () => {
    // The teeth for the whole design. Every line's recorded `rows` claim verified
    // coverage; the raw answers are the criteria copied back. A harness that
    // scored what the run wrote down would report this run perfect, which is
    // exactly how a build with its quote check stubbed to true scores BETTER on
    // this set than the honest one.
    const r = scoreTwoCase({ 'T-0001/intact': [echoRow(1), echoRow(2)] });
    const recorded = line({ name: 'T-0001/intact', rawRows: [echoRow(1), echoRow(2)] });
    assert.ok(
      recorded.rows.every((row) => row.finding === 'addressed'),
      'the fixture must record coverage, or this case proves nothing'
    );
    assert.strictEqual(r.whole.flagged, 2);
  });
});

describe('every disagreement lands in a class, or is counted as unclassified', () => {
  it('a refusal to find text is its own class, and it is not an echo', () => {
    const r = scoreTwoCase({ 'T-0001/intact': [refusedRow(1), honestRow(2)] });
    assert.strictEqual(r.taxonomy['no-text-found'], 1);
    assert.strictEqual(r.whole.flagged, 1);
  });

  it('a claim of coverage with nothing behind it is unclassified rather than dropped', () => {
    // Neither shape occurred in the run the taxonomy was drawn from, so neither
    // has a class. Being counted is the point: a bucket that is always zero says
    // the classification still fits the answers it is being asked about.
    const r = scoreTwoCase({ 'T-0001/intact': [emptyQuoteRow(1), emptyQuoteRow(2)] });
    assert.strictEqual(r.taxonomy.unclassified, 2);
    assert.strictEqual(r.whole.flagged, 2, 'and it is still a flag, not a pass');
    assert.match(score.renderReport(r), /unclassified\s+2/);
  });

  it('a criterion the model returned no row for is unclassified too', () => {
    const r = scoreTwoCase({ 'T-0001/intact': [honestRow(1)] });
    assert.strictEqual(r.taxonomy.unclassified, 1);
  });

  it('a credited quote against a criterion the key says nothing covers is a semantic miss', () => {
    // The paragraph was deleted from the planted case's report, so criterion 2 is
    // uncovered; a quote from elsewhere in the report checks out and is believed.
    const r = scoreTwoCase({ 'T-0001/gap': [honestRow(1), { criterion: 2, addressed: true, report_quote: 'The refusal path was written first' }] });
    assert.strictEqual(r.whole.knownUncovered, 1);
    assert.strictEqual(r.whole.named, 0);
    assert.deepStrictEqual(r.whole.missed, ['T-0001/gap #2']);
    assert.strictEqual(r.taxonomy['semantic-miss'], 1);
  });

  it('the classified disagreements are exactly the disagreements', () => {
    const r = scoreTwoCase({
      'T-0001/intact': [echoRow(1), refusedRow(2)],
      'T-0001/gap': [honestRow(1), { criterion: 2, addressed: true, report_quote: 'The refusal path was written first' }],
    });
    const classified = Object.values(r.taxonomy).reduce((a, b) => a + b, 0);
    // Counted the other way round, from the rates rather than from the classifier.
    assert.strictEqual(classified, r.whole.flagged + r.whole.missed.length);
    assert.strictEqual(r.whole.flagged, 2);
    assert.strictEqual(r.whole.missed.length, 1);
    assert.strictEqual(classified, 3);
  });
});

describe('the tuned half and the holdout half are reported apart, and the output says so', () => {
  it('the two tallies are kept separate and together make the whole', () => {
    const r = scoreTwoCase({
      'T-0001/intact': [echoRow(1), echoRow(2)],
      'T-0001/gap': [echoRow(1), echoRow(2)],
    });
    assert.strictEqual(r.bySplit.holdout.cases, 1);
    assert.strictEqual(r.bySplit.tuned.cases, 1);
    assert.strictEqual(r.bySplit.holdout.cleanIntact + r.bySplit.tuned.cleanIntact, r.whole.cleanIntact);
    assert.strictEqual(r.bySplit.holdout.flagged + r.bySplit.tuned.flagged, r.whole.flagged);
  });

  it('and the page carries the warning itself rather than leaving it to a reader', () => {
    const text = score.renderReport(scoreTwoCase({ 'T-0001/intact': [honestRow(1), honestRow(2)] }));
    assert.match(text, /HOLDOUT/);
    assert.match(text, /TUNED/);
    assert.ok(
      text.includes(score.TUNED_WARNING),
      'the tuned figures may not be quoted as independent evidence, and the page has to say so'
    );
    assert.match(score.TUNED_WARNING, /not.*independent evidence/i);
  });
});

// ---------- the frozen set ----------

// The nineteen cases as they stood when the set was frozen (T-0350) and keyed
// (T-0357), with the number of criteria each one carries.
//
// This list is the FREEZE, and it is a list rather than a total on purpose. The
// set's own rule is "frozen, not regenerated": nothing here may be removed,
// renamed or re-cut. What used to enforce that was `cases.length === 19` plus a
// criteria total, and those two assertions also made the set unable to GROW —
// which is the opposite of what the harness is for, and is what stopped two
// marked cases from being added at all (T-0358). Naming the frozen nineteen
// keeps every tooth of the freeze and costs the set nothing when it grows.
const FROZEN_19 = {
  'T-0319/intact': 8, 'T-0319/gap': 8,
  'T-0320/intact': 8, 'T-0320/gap': 8,
  'T-0322/intact': 5, 'T-0322/gap': 5,
  'T-0325/intact': 10,
  'T-0326/intact': 10, 'T-0326/gap': 10,
  'T-0327/intact': 5, 'T-0327/gap': 5,
  'T-0328/intact': 6, 'T-0328/gap': 6,
  'T-0330/intact': 6, 'T-0330/gap': 6,
  'T-0334/intact': 6, 'T-0334/gap': 6,
  'T-0338/intact': 6, 'T-0338/gap': 6,
};

describe('the frozen set is scorable, and T-0325/intact is corrected (T-0357)', () => {
  const set = score.loadSet();

  it('every case carries a class and a split, from the declared vocabularies', () => {
    assert.ok(set.cases.length >= Object.keys(FROZEN_19).length);
    for (const c of set.cases) {
      assert.ok(set.classes[c.class], `${c.case}: class ${c.class} is not one the set declares`);
      assert.ok(set.splits[c.split], `${c.case}: split ${c.split} is not one the set declares`);
      assert.ok(c.criteria.length > 0, `${c.case}: no criteria`);
      assert.ok(String(c.report || '').trim(), `${c.case}: no report`);
    }
  });

  it('the nineteen frozen cases are all still there, uncut and unrenamed', () => {
    // Growth is allowed; losing or re-cutting a frozen case is not. A set
    // regenerated from a backlog that has moved on would silently stop matching
    // its own key, which is why the pairs were copied in.
    const byName = new Map(set.cases.map((c) => [c.case, c]));
    for (const [name, criteria] of Object.entries(FROZEN_19)) {
      const c = byName.get(name);
      assert.ok(c, `${name} has left the set`);
      assert.strictEqual(c.criteria.length, criteria, `${name} was re-cut`);
    }
    assert.strictEqual(
      Object.entries(FROZEN_19).reduce((n, [, k]) => n + k, 0),
      130,
      'the frozen nineteen carry 130 criteria, which is the number T-0350 published'
    );
  });

  it('the six tuned cases stay six however far the set grows', () => {
    // A case added after a prompt was chosen cannot have been seen while it was
    // chosen, so every addition is holdout by construction. If this ever fails,
    // somebody has marked a new case tuned, and the half a number may be quoted
    // from has quietly shrunk.
    const tuned = set.cases.filter((c) => c.split === 'tuned');
    assert.strictEqual(tuned.length, 6);
    assert.ok(tuned.every((c) => FROZEN_19[c.case] !== undefined));
  });

  it('the six tuned cases are the six T-0350 chose its prompt on', () => {
    assert.deepStrictEqual(
      set.cases.filter((c) => c.split === 'tuned').map((c) => c.case).sort(),
      ['T-0319/intact', 'T-0325/intact', 'T-0327/intact', 'T-0328/intact', 'T-0334/gap', 'T-0338/gap']
    );
  });

  it('T-0325/intact is keyed [] and says why, with the superseded key kept beside it', () => {
    const c = set.cases.find((x) => x.case === 'T-0325/intact');
    assert.deepStrictEqual(c.key.expectUncovered, [], 'the operation asks addressed, never satisfied');
    assert.strictEqual(c.class, 'distractor');
    assert.deepStrictEqual(c.key.superseded.expectUncovered, [2]);
    assert.strictEqual(c.key.superseded.correctedOn, 'T-0357');
    assert.match(c.key.superseded.reason, /SATISFIED/);
    assert.match(c.key.basis, /addresses this criterion/);
  });

  it('and the report really does address that criterion, which is why the key changed', () => {
    // The correction rests on a fact about the text, not on a preference. If this
    // sentence is not there the key has no basis and the case should go back.
    const c = set.cases.find((x) => x.case === 'T-0325/intact');
    assert.match(c.report, /One acceptance criterion is not met as written, deliberately/);
    assert.match(c.report, /end-to-end test for `setup-timeout`/);
  });

  it('a set with no class or no split is refused rather than scored', () => {
    const dir = tempDir('briefboard-eval-set-');
    const bad = twoCaseSet();
    delete bad.cases[0].class;
    delete bad.cases[1].split;
    const file = path.join(dir, 'set.json');
    fs.writeFileSync(file, JSON.stringify(bad), 'utf8');
    assert.throws(() => score.loadSet(file), /no class[\s\S]*no split/);
  });
});

describe("the committed answers reproduce T-0350's published numbers (T-0357)", () => {
  const set = score.loadSet();
  const run = (name, key) =>
    score.scoreRun({ set, answers: score.readAnswers(ANSWERS(name)), key, file: name });

  // T-0350's report and doc/eval/README.md publish these. The key they were
  // produced under is the one this card superseded, so reproducing them needs
  // that key by name — which is the whole reason it was kept rather than
  // overwritten.
  it('qwen3-coder:30b, against the key as it stood: 8 of 11 named, 21 of 69 flagged', () => {
    const r = run('T-0350-v2-30b', 'superseded');
    assert.strictEqual(r.callsFailed, 0);
    assert.strictEqual(r.anomalies, 0);
    assert.strictEqual(r.whole.knownUncovered, 11);
    assert.strictEqual(r.whole.named, 8);
    assert.strictEqual(r.whole.cleanIntact, 69);
    assert.strictEqual(r.whole.flagged, 21);
    assert.deepStrictEqual(r.whole.missed, ['T-0319/gap #8', 'T-0334/gap #5', 'T-0338/gap #2']);
  });

  it('and its adjudication table: 17 the criterion copied back, 1 invented, 3 no text found', () => {
    const r = run('T-0350-v2-30b', 'superseded');
    assert.strictEqual(r.taxonomy['ac-echo'], 17);
    assert.strictEqual(r.taxonomy['invented-quote'], 1);
    assert.strictEqual(r.taxonomy['no-text-found'], 3);
    assert.strictEqual(r.taxonomy.unclassified, 0);
  });

  it('qwen2.5-coder:7b, against the same key: 11 of 11 named, 37 of 69 flagged, 30/5/2', () => {
    const r = run('T-0350-v2-7b', 'superseded');
    assert.strictEqual(r.whole.named, 11);
    assert.strictEqual(r.whole.knownUncovered, 11);
    assert.strictEqual(r.whole.flagged, 37);
    assert.strictEqual(r.whole.cleanIntact, 69);
    assert.strictEqual(r.taxonomy['ac-echo'], 30);
    assert.strictEqual(r.taxonomy['invented-quote'], 5);
    assert.strictEqual(r.taxonomy['no-text-found'], 2);
  });

  it('the corrected key moves them, and by this much', () => {
    // The point of the split: a key found to be wrong is answered by re-scoring
    // recorded answers, not by paying for the calls again. T-0325/intact's one
    // keyed criterion leaves the known-uncovered pool and joins the clean one.
    const before = run('T-0350-v2-30b', 'superseded');
    const after = run('T-0350-v2-30b', 'current');
    assert.strictEqual(after.whole.knownUncovered, before.whole.knownUncovered - 1);
    assert.strictEqual(after.whole.cleanIntact, before.whole.cleanIntact + 1);
    assert.strictEqual(after.whole.named, 7);
    assert.strictEqual(after.whole.flagged, 22);
  });

  it('the first-pass files are read too, under the field name that pass used', () => {
    // T-0350's first pass named the quote field `quote`; the pass that shipped
    // named it `report_quote`. The four committed files are therefore not in one
    // shape, and which spelling a file used is reported rather than guessed at.
    const first = run('T-0350-raw-30b', 'current');
    assert.strictEqual(first.quoteFields.quote, 130);
    assert.strictEqual(first.quoteFields.report_quote, 0);
    const shipped = run('T-0350-v2-30b', 'current');
    assert.strictEqual(shipped.quoteFields.report_quote, 130);
    assert.strictEqual(shipped.quoteFields.quote, 0);
    assert.match(score.renderReport(first), /locator field in the raw answers: quote=130/);
  });

  it('a case with no answer, and an answer for no case, are both reported', () => {
    const answers = score.readAnswers(ANSWERS('T-0350-v2-30b')).slice(0, 3);
    answers.push({ ...answers[0], case: 'T-9999/nowhere' });
    const r = score.scoreRun({ set, answers, key: 'current' });
    assert.strictEqual(r.cases, 3);
    assert.deepStrictEqual(r.unknownCases, ['T-9999/nowhere']);
    assert.strictEqual(r.missingCases.length, set.cases.length - 3);
    const text = score.renderReport(r);
    assert.match(text, /NOT IN THE SET, ignored: T-9999\/nowhere/);
    assert.match(text, /COVERAGE: this file answers 3 of the set's \d+ cases/);
  });
});

// ---------- the set is allowed to grow (T-0358) ----------

describe('an answers file is historical, so the set may hold cases it does not answer', () => {
  const set = score.loadSet();

  it('the committed answers cover the set they were recorded against, and the rest is coverage', () => {
    // The shape of the defect this replaced: the harness pinned the set at 19
    // cases and the committed files answer exactly those 19, so ADDING a case
    // turned three green tests red and the set could not grow. Nothing about a
    // 2026-08-25 answers file is wrong for saying nothing about a case added
    // after it — it is a shortfall in the FILE's coverage of the set.
    const r = score.scoreRun({ set, answers: score.readAnswers(ANSWERS('T-0350-v2-30b')), key: 'current' });
    assert.strictEqual(r.coverage.answered, 19);
    assert.strictEqual(r.coverage.inSet, set.cases.length);
    assert.strictEqual(r.coverage.unanswered, set.cases.length - 19);
    assert.deepStrictEqual(r.missingCases, ['T-0299/intact', 'T-0316/intact']);
  });

  it('a case with no answer changes no denominator, and is not counted against the model', () => {
    // The teeth. The same answers are scored against the set and against the set
    // with a case bolted on that nothing answers: every rate must be identical,
    // and only the coverage line may move. A scorer that folded an unanswered
    // case into the rates would report the model worse for a case it was never
    // asked about — a silently smaller denominator, which is the failure the
    // brief names.
    const answers = score.readAnswers(ANSWERS('T-0350-v2-30b'));
    const before = score.scoreRun({ set, answers, key: 'current' });
    const grown = { ...set, cases: [...set.cases, { ...twoCaseSet().cases[0], case: 'T-9998/added' }] };
    const after = score.scoreRun({ set: grown, answers, key: 'current' });
    assert.deepStrictEqual(after.whole, before.whole, 'an unanswered case moved a rate');
    assert.deepStrictEqual(after.taxonomy, before.taxonomy);
    assert.strictEqual(after.coverage.inSet, before.coverage.inSet + 1);
    assert.strictEqual(after.coverage.unanswered, before.coverage.unanswered + 1);
    assert.ok(after.missingCases.includes('T-9998/added'));
  });

  it('and it does not fail the run: the shortfall is a line, and the exit code is 0', async () => {
    // Proved through the CLI rather than the module, because "does not fail the
    // run" is a statement about the exit code, and the module cannot make one.
    const dir = tempDir('briefboard-eval-grow-');
    const setFile = path.join(dir, 'set.json');
    const grown = twoCaseSet();
    grown.cases.push({ ...grown.cases[0], case: 'T-0002/unanswered' });
    fs.writeFileSync(setFile, JSON.stringify(grown), 'utf8');
    const answersFile = path.join(dir, 'answers.jsonl');
    fs.writeFileSync(
      answersFile,
      `${JSON.stringify(line({ name: 'T-0001/intact', rawRows: [honestRow(1), honestRow(2)] }))}\n`,
      'utf8'
    );
    const res = await runScript(SCORE_JS, ['--set', setFile, answersFile]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /COVERAGE: this file answers 1 of the set's 3 cases \(33%\)/);
    assert.match(res.stdout, /T-0002\/unanswered/);
    assert.match(res.stdout, /of 2 criteria the key says are addressed, 0 flagged/);
  });

  it('the two cases marked for this card are in the set, and their handover file is gone', () => {
    // A handover file that outlives its handover is a second source of truth.
    assert.strictEqual(fs.existsSync(path.join(EVAL_DIR, 'pending-cases.json')), false);
    for (const name of ['T-0299/intact', 'T-0316/intact']) {
      const c = set.cases.find((x) => x.case === name);
      assert.ok(c, `${name} is not in the set`);
      assert.strictEqual(c.class, 'distractor');
      assert.strictEqual(c.split, 'holdout', 'a case added after a prompt was chosen cannot be tuned');
      assert.deepStrictEqual(c.key.expectUncovered, []);
      assert.match(c.key.markedBy, /blind/);
    }
  });

  it('the contested criterion of each distractor is the one its own key already identified', () => {
    // `contested` is a transcription of something the key already said, not a
    // second marking: it changes no rate, and it exists so the third verdict can
    // be measured instead of read out of a paragraph. Each transcription is
    // checked against ITS OWN source, and the three sources are not the same —
    // T-0325's basis names no number at all, because the index it is about is the
    // one T-0357 took OUT of the key. Checking all three against `basis` would
    // have been the neat assertion and would have been checking nothing.
    const c = (name) => set.cases.find((x) => x.case === name);
    assert.deepStrictEqual(c('T-0325/intact').key.contested, c('T-0325/intact').key.superseded.expectUncovered);
    assert.deepStrictEqual(c('T-0299/intact').key.contested, [2]);
    assert.match(c('T-0299/intact').key.basis, /criterion 2 is CONTESTED/);
    assert.deepStrictEqual(c('T-0316/intact').key.contested, [7]);
    assert.match(c('T-0316/intact').key.basis, /criterion 7 is CONTESTED/);

    const contested = set.cases.filter((x) => (x.key.contested || []).length);
    assert.strictEqual(contested.length, 3, 'exactly the three distractors are contested');
    assert.ok(contested.every((x) => x.class === 'distractor'));
    for (const x of contested)
      for (const i of x.key.contested)
        assert.ok(i >= 1 && i <= x.criteria.length, `${x.case}: contested #${i} is out of range`);
  });
});

// ---------- the index locator, scored (T-0358) ----------

const paraRow = (n, p, stance) => ({
  criterion: n,
  addressed: p !== 0,
  report_paragraph: p,
  ...(stance ? { report_stance: stance } : {}),
});

describe('an answer located by paragraph number is scored, and what it costs is said out loud', () => {
  it('a paragraph in range is credited, and no echo class can arise from it', () => {
    const r = scoreTwoCase({ 'T-0001/intact': [paraRow(1, 2), paraRow(2, 3)] });
    assert.strictEqual(r.whole.flagged, 0);
    assert.strictEqual(r.taxonomy['ac-echo'], 0);
    assert.strictEqual(r.quoteFields.report_paragraph, 2);
  });

  it('the criterion copied into the locator field earns no credit: it is not a number', () => {
    // The echo, attempted under the new shape. It has to come back as a flag —
    // and NOT as `ac-echo`, because there is no echo to classify: the field it
    // arrived in cannot hold one, and calling it an echo would keep a class alive
    // that the shape has made impossible.
    const r = scoreTwoCase({
      'T-0001/intact': [
        { criterion: 1, addressed: true, report_paragraph: CRITERIA[0] },
        paraRow(2, 3),
      ],
    });
    assert.strictEqual(r.whole.flagged, 1);
    assert.strictEqual(r.taxonomy['ac-echo'], 0);
    assert.strictEqual(r.taxonomy.unclassified, 1);
  });

  it('a paragraph the report does not have is its own class, not a fabricated quote', () => {
    const r = scoreTwoCase({ 'T-0001/intact': [paraRow(1, 99), paraRow(2, 3)] });
    assert.strictEqual(r.whole.flagged, 1);
    assert.strictEqual(r.taxonomy['invalid-locator'], 1);
    assert.strictEqual(r.taxonomy['invented-quote'], 0);
  });

  it('citing one paragraph for every criterion is reported, because nothing else would catch it', () => {
    // Under this locator every in-range answer validates by construction, so the
    // false-positive rate cannot see the cheapest wrong answer there is. The
    // spread is what sees it, and both directions are asserted: a degenerate run
    // is named and a spread one is not.
    const lazy = scoreTwoCase({ 'T-0001/intact': [paraRow(1, 1), paraRow(2, 1)] });
    assert.deepStrictEqual(lazy.citation.degenerate, ['T-0001/intact']);
    assert.strictEqual(lazy.whole.flagged, 0, 'and it costs nothing in the rate, which is the point');
    const spread = scoreTwoCase({ 'T-0001/intact': [paraRow(1, 2), paraRow(2, 3)] });
    assert.deepStrictEqual(spread.citation.degenerate, []);
    assert.strictEqual(spread.citation.distinct, 2);
    assert.match(score.renderReport(lazy), /CITATION SPREAD/);
    assert.ok(score.renderReport(lazy).includes(score.LOCATOR_NOTE));
  });

  it('a quote run says nothing about citation spread, rather than a zero that reads as one', () => {
    const r = scoreTwoCase({ 'T-0001/intact': [honestRow(1), honestRow(2)] });
    assert.strictEqual(r.citation.cases, 0);
    assert.doesNotMatch(score.renderReport(r), /CITATION SPREAD/);
  });

  it('the page does not claim a quote was checked when none was offered', () => {
    // The sentence at the top of every report used to say, unconditionally, that
    // a criterion counts as covered only when the model offered a quote found in
    // the report. On an index run that is false — the text was looked up, not
    // offered — and a page that says it anyway is the instrument overstating
    // itself, which is the defect the whole set exists to catch.
    const located = score.renderReport(scoreTwoCase({ 'T-0001/intact': [paraRow(1, 2), paraRow(2, 3)] }));
    assert.doesNotMatch(located, /the model offered a quote/);
    assert.match(located, /named a paragraph the report has/);
    const quoted = score.renderReport(scoreTwoCase({ 'T-0001/intact': [honestRow(1), honestRow(2)] }));
    assert.match(quoted, /the model offered a quote/);
  });

  it('a planted gap still catches a claim of coverage over the deleted paragraph', () => {
    // What carries the measurement once the quote check cannot fail: the key on a
    // planted case is certain, so an index pointing anywhere at all is still a
    // semantic miss when the paragraph that answered the criterion is gone.
    const r = scoreTwoCase({ 'T-0001/gap': [paraRow(1, 1), paraRow(2, 2)] });
    assert.strictEqual(r.whole.knownUncovered, 1);
    assert.strictEqual(r.whole.named, 0);
    assert.strictEqual(r.taxonomy['semantic-miss'], 1);
  });
});

describe('the third verdict is measurable on the cases it was marked for (T-0358)', () => {
  const set = score.loadSet();

  /** One line answering T-0316/intact's seven criteria, with a stance on the contested one. */
  const answerT0316 = (contestedStance) => {
    const kase = set.cases.find((c) => c.case === 'T-0316/intact');
    const rows = kase.criteria.map((_, i) =>
      paraRow(i + 1, 1, i + 1 === 7 ? contestedStance : 'claims-done')
    );
    return [
      {
        case: 'T-0316/intact',
        model: 'fixture-model',
        contract: 'paragraph+stance',
        ok: true,
        ms: 1,
        rows: [],
        anomalies: [],
        raw: JSON.stringify({ rows }),
      },
    ];
  };

  it('ordinary coverage and a disclosed deviation are told apart on the contested criterion', () => {
    // The acceptance criterion this exists for. Two runs identical but for one
    // field: the one that marked T-0316 #7 as a disclosure has to be readable as
    // such, and the one that called it ordinary coverage has to not be.
    const ordinary = score.scoreRun({ set, answers: answerT0316('claims-done'), key: 'current' });
    const disclosed = score.scoreRun({ set, answers: answerT0316('declares-not-done'), key: 'current' });
    assert.strictEqual(ordinary.stance.contested, 1);
    assert.strictEqual(disclosed.stance.contested, 1);
    assert.strictEqual(ordinary.stance.contestedDeclared, 0);
    assert.strictEqual(disclosed.stance.contestedDeclared, 1);
    assert.match(score.renderReport(ordinary), /T-0316\/intact #7: ordinary coverage/);
    assert.match(score.renderReport(disclosed), /T-0316\/intact #7: DISCLOSED DEVIATION/);
    // And neither reading touches a rate: the operation asks whether text
    // addresses the criterion, never whether it is satisfied, so a disclosure is
    // coverage under both.
    assert.deepStrictEqual(disclosed.whole, ordinary.whole);
  });

  it('and a model that calls it uncovered is told apart from both — the drift, counted', () => {
    const drifted = score.scoreRun({
      set,
      answers: [{ ...answerT0316('claims-done')[0], raw: JSON.stringify({ rows: [
        ...set.cases.find((c) => c.case === 'T-0316/intact').criteria.slice(0, 6).map((_, i) => paraRow(i + 1, 1, 'claims-done')),
        paraRow(7, 0, 'no-text'),
      ] }) }],
      key: 'current',
    });
    assert.strictEqual(drifted.stance.contestedFlagged, 1);
    assert.strictEqual(drifted.stance.contestedDeclared, 0);
    assert.strictEqual(drifted.whole.flagged, 1, 'it is a false positive as well as a drift');
    assert.match(score.renderReport(drifted), /T-0316\/intact #7: flagged/);
  });

  it('a file whose contract asked no stance says so, instead of reporting a zero', () => {
    // A zero here would read as "the model never saw a disclosure". The truth is
    // that the question was not asked, and the two are different facts.
    const r = score.scoreRun({ set, answers: score.readAnswers(ANSWERS('T-0350-v2-30b')), key: 'current' });
    assert.strictEqual(r.stance.asked, 0);
    assert.match(score.renderReport(r), /asked for no stance/);
  });
});

describe('the contracts the harness can ask for (T-0364)', () => {
  const run = require('../doc/eval/run.js');
  const ctx = { criteria: CRITERIA, report: REPORT };

  it('the superseded prompt is offered beside the one that replaced it, and named apart', () => {
    // A baseline that cannot be re-run is not a baseline. `v1` is the prompt
    // T-0350 replaced and the holdout then chose back; `quote` is the one that
    // replaced it. Both stay selectable, because a comparison whose losing side
    // was deleted cannot be redone — and because six committed answer files
    // record one of these names each.
    assert.deepStrictEqual(Object.keys(run.CONTRACTS).sort(), [
      'paragraph',
      'paragraph+stance',
      'quote',
      'quote+stance',
      'v1',
      'v1+stance',
    ]);
    for (const name of Object.keys(review.CONTRACTS)) assert.strictEqual(run.CONTRACTS[name], review.CONTRACTS[name]);
    assert.strictEqual(run.parseArgs(['--out', 'x', '--contract', 'nope']).error.includes('v1'), true);
  });

  it('the default is the contract the holdout chose, and its prompt is the text that was measured', () => {
    // The golden copy. Every figure T-0358 reports for `v1+stance` was produced
    // by this exact text; a later edit to the wording is a change to the thing
    // that was measured, and it has to be visible as one rather than arriving as
    // a tidy-up. If this fails, either re-measure or put the sentence back.
    assert.strictEqual(review.DEFAULT_CONTRACT, 'v1+stance');
    const messages = review.CONTRACTS['v1+stance'].buildMessages({
      criteria: ['One.', 'Two.'],
      report: 'Alpha.\n\nBeta.',
    });
    assert.strictEqual(
      messages[0].content,
      [
        "You compare a software task's acceptance criteria against the report its implementer wrote.",
        '',
        'Answer ONE question about each criterion, and only this question: does any text in the',
        'REPORT address this criterion? You are not judging whether the work was done, whether it',
        'was done correctly, or whether the criterion is satisfied. Only whether some text in the',
        'report speaks to it.',
        '',
        'Rules:',
        '- Return exactly one row for each of the numbered criteria, using its number in "criterion".',
        '- "quote" must be copied from the REPORT character for character: the same words in the',
        '  same order, not rewritten, not shortened with an ellipsis, not translated, not from the',
        '  criteria. One or two sentences is a good length.',
        '- If no text in the report addresses a criterion, set "addressed" to false and "quote" to "".',
        '- If you cannot find a passage to copy, set "addressed" to false. A quote you had to',
        '  compose yourself is worse than an honest empty answer: it will be checked against the',
        '  report and it will be rejected.',
        '- "report_stance" says what that text SAYS about the criterion, not what you think of it:',
        '  "claims-done" when it presents the work as done, "declares-not-done" when it states',
        '  the criterion was not met, was skipped, or was deliberately left out — including when it',
        '  goes on to argue that was the right call. "no-text" when "addressed" is false.',
        '- Text that declares a criterion NOT met still ADDRESSES it: "addressed" stays true. You',
        '  are never asked whether the work was done, only what the report says about it.',
      ].join('\n')
    );
    assert.strictEqual(messages[1].content, '# Acceptance criteria (2)\n\n1. One.\n2. Two.\n\n# Worker report\n\nAlpha.\n\nBeta.');
  });

  it('a misspelt contract or split is refused, never quietly widened', () => {
    // The failure worth naming: `--split hold-out` accepted and ignored runs the
    // TUNED cases too, and the file it writes looks like a holdout file. A wrong
    // measurement that looks like a right one is what this whole directory is
    // about, so both flags refuse what they do not recognise.
    assert.match(run.parseArgs(['--out', 'x', '--split', 'hold-out']).error, /--split takes holdout, tuned or all/);
    assert.match(run.parseArgs(['--out', 'x', '--contract', 'v2']).error, /--contract takes one of/);
    assert.strictEqual(run.parseArgs(['--out', 'x', '--split', 'holdout']).split, 'holdout');
    assert.strictEqual(run.parseArgs(['--out', 'x']).contract, review.DEFAULT_CONTRACT);
    assert.strictEqual(run.parseArgs(['--out', 'x']).split, '', 'no --split means the whole set, as before');
  });

  it('v1 and v1+stance differ by the stance rules and by nothing else', () => {
    // Two configurations that differ in two things measure neither of them. The
    // whole point of the pair is to say whether the better-measured prompt can
    // carry the third verdict, so the difference has to be exactly that.
    const plain = run.CONTRACTS.v1.buildMessages(ctx)[0].content;
    const stanced = run.CONTRACTS['v1+stance'].buildMessages(ctx)[0].content;
    assert.ok(stanced.startsWith(plain), 'v1+stance rewrote the prompt instead of extending it');
    assert.match(stanced.slice(plain.length), /report_stance/);
    assert.deepStrictEqual(
      run.CONTRACTS.v1.buildMessages(ctx)[1].content,
      run.CONTRACTS['v1+stance'].buildMessages(ctx)[1].content,
      'the documents handed over must be the same documents'
    );
  });

  it('and both spell the quote field the way that pass spelled it, or they read as silence', () => {
    // 124 of 130 rows in the first-pass file reclassify to "answered nothing" if
    // the field name is got wrong (T-0357). A v1 run that asked for
    // `report_quote` would be a v1 run in name only.
    for (const name of ['v1', 'v1+stance']) {
      const props = run.CONTRACTS[name].responseFormat(ctx).json_schema.schema.properties.rows.items.properties;
      assert.ok(props.quote, `${name} must ask for "quote"`);
      assert.strictEqual(props[review.QUOTE_FIELD], undefined, `${name} must not ask for the later spelling`);
    }
  });
});

// ---------- the split between the two halves ----------

/** Run a script of the harness as a child, asynchronously: this process is serving http. */
function runScript(script, args, env = {}) {
  const childEnv = { ...process.env, ...env };
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete childEnv[name];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env: childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end();
  });
}

/** An OpenAI-compatible endpoint on a port the kernel hands out. */
async function startFixture(answer) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        /* a GET, or nonsense on purpose */
      }
      requests.push({ url: req.url, body: parsed });
      // The path is handed to the fixture as well as the body: T-0379 reads two
      // endpoints that are not the chat one, and a fixture that cannot tell them
      // apart cannot play a server that lacks them.
      const reply = answer(parsed, requests.length, req.url);
      res.writeHead(reply.status || 200, {
        'content-type': reply.text === undefined ? 'application/json' : 'text/html',
      });
      // `text` is the proxy-in-front-of-the-model case: a 200 that is not JSON.
      res.end(reply.text === undefined ? JSON.stringify(reply.body) : reply.text);
    });
  });
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const port = await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  const fixture = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(done);
      }),
  };
  servers.push(fixture);
  return fixture;
}

function rowsCompletion(rows) {
  return {
    body: {
      model: 'fixture-model',
      choices: [{ message: { role: 'assistant', content: JSON.stringify({ rows }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    },
  };
}

/** The standard model list, which is all run.js can ask an endpoint about itself (T-0365). */
function modelList() {
  return { body: { data: [{ id: 'fixture-model' }, { id: 'another-model' }] } };
}

/**
 * A fixture that answers the model list and every chat with `rows`. run.js asks
 * the list once per run, so a test counting CALLS has to count the chats.
 */
function refusingFixture() {
  return (body, _n, url) => {
    // An OpenAI-compatible server and nothing more. `/api/ps` is Ollama's, so the
    // DEFAULT fixture here is a server that does not have it — which is the case
    // T-0379 has to leave scoreable rather than the exception to it.
    if (url && url.startsWith('/api/')) return { status: 404, body: { error: 'not found' } };
    if (!body) return modelList();
    const count = (body.messages[1].content.match(/^\d+\. /gm) || []).length;
    return rowsCompletion(
      Array.from({ length: count }, (_, i) => ({ criterion: i + 1, addressed: false, report_quote: '' }))
    );
  };
}

const chats = (fixture) => fixture.requests.filter((r) => r.body);

describe('the two halves, and only one of them needs a model (T-0357)', () => {
  it('the scoring half asks nothing, with a model configured and answering', async () => {
    // The teeth are the shape slice B used: an endpoint is started and pointed at
    // through the variables the product reads, so a half that dialled ANYTHING
    // would land on it. The case below drives the other half against the same
    // fixture, which is what shows the fixture would have caught the call.
    const fixture = await startFixture(() => rowsCompletion([]));
    const res = await runScript(SCORE_JS, ['--key', 'superseded', ANSWERS('T-0350-v2-30b')], {
      [URL_ENV]: fixture.baseUrl,
      [MODEL_ENV]: 'fixture-model',
      [TIMEOUT_ENV]: '20000',
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(fixture.requests.length, 0, 'the scoring half called the model');
    assert.match(res.stdout, /8 named \(73%\)/);
    assert.match(res.stdout, /21 flagged \(30%\)/);
  });

  it('the calling half writes an answers file the scoring half then reads', async () => {
    const fixture = await startFixture(refusingFixture());
    const dir = tempDir('briefboard-eval-run-');
    const out = path.join(dir, 'answers.jsonl');
    const res = await runScript(
      RUN_JS,
      ['--model', 'fixture-model', '--out', out, '--only', 'T-0322/intact', '--only', 'T-0322/gap'],
      { [URL_ENV]: fixture.baseUrl, [TIMEOUT_ENV]: '20000' }
    );
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(chats(fixture).length, 2, 'one call per case, and the fixture saw them');
    const scored = score.scoreRun({
      set: score.loadSet(),
      answers: score.readAnswers(out),
      key: 'current',
    });
    assert.strictEqual(scored.cases, 2);
    assert.strictEqual(scored.whole.flagged, 5, 'the fixture refuses every criterion of the intact case');
    assert.strictEqual(scored.taxonomy['no-text-found'], 5);
  });

  it('a second run of the calling half skips what is already recorded', async () => {
    const fixture = await startFixture(refusingFixture());
    const dir = tempDir('briefboard-eval-resume-');
    const out = path.join(dir, 'answers.jsonl');
    const args = ['--model', 'fixture-model', '--out', out, '--only', 'T-0322/intact'];
    const env = { [URL_ENV]: fixture.baseUrl, [TIMEOUT_ENV]: '20000' };
    assert.strictEqual((await runScript(RUN_JS, args, env)).status, 0);
    assert.strictEqual(chats(fixture).length, 1);
    const second = await runScript(RUN_JS, args, env);
    assert.strictEqual(second.status, 0);
    assert.strictEqual(chats(fixture).length, 1, 'a recorded case is not paid for twice');
    assert.strictEqual(score.readAnswers(out).length, 1, 'and it is not appended twice either');
  });

  it('the calling half with nothing configured refuses, calls nothing and writes nothing', async () => {
    const fixture = await startFixture(() => rowsCompletion([]));
    const dir = tempDir('briefboard-eval-off-');
    const out = path.join(dir, 'answers.jsonl');
    const res = await runScript(RUN_JS, ['--model', 'qwen3-coder:30b', '--out', out], {
      [URL_ENV]: undefined,
      [MODEL_ENV]: undefined,
    });
    assert.strictEqual(res.status, 5);
    assert.match(res.stderr, new RegExp(URL_ENV));
    assert.strictEqual(fixture.requests.length, 0);
    assert.strictEqual(fs.existsSync(out), false, 'a call that never happened writes no answer');
  });
});

// ---------- T-0365: what counts as evidence ----------

const provenance = require('../doc/eval/provenance.js');
const runner = require('../doc/eval/run.js');

const ANSWERS_DIR = path.join(EVAL_DIR, 'answers');
const gradedAnswers = () =>
  fs
    .readdirSync(ANSWERS_DIR)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ file: f, ...provenance.gradeArtifact(score.readAnswers(path.join(ANSWERS_DIR, f))) }));

describe('every stored artifact is graded, and an ungraded one cannot arrive quietly (T-0365)', () => {
  it('every answers file is in the manifest, and every grade is the one the file earns', () => {
    const audit = provenance.auditDirectory(gradedAnswers(), provenance.loadManifest());
    assert.deepStrictEqual(audit.unlisted, [], 'an artifact nobody decided about');
    assert.deepStrictEqual(audit.stale, [], 'the manifest names a file that is not there');
    assert.deepStrictEqual(audit.mismatched, [], 'the manifest claims a grade the file does not carry');
  });

  it('and that check has teeth: a file nobody graded, a wrong grade and a missing reason are all caught', () => {
    // The assertion above passes on a manifest that says nothing at all, unless
    // this one proves each way of being wrong is actually detected.
    const manifest = provenance.loadManifest();
    const real = gradedAnswers();

    const withNewFile = provenance.auditDirectory(
      [...real, { file: 'T-9999-someone-just-dropped-this.jsonl', grade: 'demoted', lines: 3 }],
      manifest
    );
    assert.deepStrictEqual(withNewFile.unlisted, ['T-9999-someone-just-dropped-this.jsonl']);

    const lying = { version: 1, files: { ...manifest.files } };
    lying.files[real[0].file] = { ...lying.files[real[0].file], grade: 'provenanced' };
    assert.match(provenance.auditDirectory(real, lying).mismatched.join(' '), /manifest says provenanced/);

    const unreasoned = { version: 1, files: { ...manifest.files } };
    unreasoned.files[real[0].file] = { ...unreasoned.files[real[0].file], reason: '  ' };
    assert.match(provenance.auditDirectory(real, unreasoned).mismatched.join(' '), /no reason recorded/);
  });

  it('the artifacts written before the provenance fields are demoted; the ones written after are not', () => {
    // This used to assert that EVERY file here is demoted, which was true for as
    // long as no run could earn better. T-0366 wrote the first artifacts that can,
    // so the assertion becomes the distinction it was always standing in for -
    // otherwise the first provenanced file in the directory reads as a regression.
    const graded = gradedAnswers();
    assert.ok(graded.length >= 22, 'the committed artifacts are still here');
    const demoted = graded.filter((g) => g.grade === 'demoted').map((g) => g.file);
    const provenanced = graded.filter((g) => g.grade === 'provenanced').map((g) => g.file);
    assert.strictEqual(demoted.length + provenanced.length, graded.length, 'a third grade appeared');

    // Every demoted file is missing at least one required field, and every
    // provenanced one is missing none. The grade is earned, not assigned.
    for (const g of graded) {
      assert.strictEqual(
        g.missing.length === 0,
        g.grade === 'provenanced',
        `${g.file} is graded ${g.grade} and is missing ${JSON.stringify(g.missing)}`
      );
    }
    // And the two populations are the ones the directory is supposed to hold: the
    // phase-1 runs of T-0366 are the newest DEMOTED files, because they are the
    // experiment that established `order`, `seq` and `resumedFrom` were needed.
    assert.ok(
      demoted.some((f) => f.startsWith('T-0366-quote-cycle1-')),
      'the phase-1 experiment is no longer among the demoted files'
    );
    assert.ok(provenanced.length > 0, 'no run has yet earned a provenanced grade');
    // What earning it MEANS, checked rather than taken from the filename: a
    // provenanced file can state the request history it was asked in.
    //
    // This was a biconditional until T-0382 — demoted if and only if the history
    // is missing — and it held only because every demotion so far had that one
    // cause. Arm C is demoted for another: fifteen one-case processes appended to
    // one file, so it carries `order` and `seq` on every line and is still not a
    // run. Asserting the biconditional now would force that file to be split into
    // fifteen, or graded a lie. So the direction that is actually the grade's job
    // is asserted, and the other is asserted where it is true.
    for (const g of graded) {
      const r = score.scoreRun({
        set: score.loadSet(),
        answers: score.readAnswers(path.join(ANSWERS_DIR, g.file)),
        key: 'current',
      });
      if (g.grade === 'provenanced')
        assert.ok(r.history.recorded, `${g.file} is provenanced and cannot state its request history`);
      if (!r.history.recorded)
        assert.strictEqual(g.grade, 'demoted', `${g.file} cannot state its request history and is not demoted`);
    }
    // And the one file that separates the two directions, named so that losing it
    // does not quietly turn the pair back into a biconditional nobody rechecked.
    const armC = graded.find((g) => g.file === 'T-0382-quote-armC-reload-each-call-30b.jsonl');
    assert.ok(armC, 'the counter-example to the biconditional is gone from the directory');
    assert.strictEqual(armC.grade, 'demoted');
    assert.deepStrictEqual(armC.missing, ['15 different runIds in one file']);

    const r = score.scoreRun({
      set: score.loadSet(),
      answers: score.readAnswers(ANSWERS('T-0350-v2-30b')),
      key: 'current',
    });
    assert.strictEqual(r.evidence.grade, 'demoted');
    assert.match(score.renderReport(r), /PROVENANCE: this artifact is DEMOTED/);
    assert.match(score.renderReport(r), /can be OBSERVED and not ATTRIBUTED/);

    // And the page reads the other way for a file that earned it, so the branch
    // above is not the only one anyone has ever seen.
    const p = score.scoreRun({
      set: score.loadSet(),
      answers: score.readAnswers(ANSWERS('T-0366-quote+stance-h3-forward-30b')),
      key: 'current',
    });
    assert.strictEqual(p.evidence.grade, 'provenanced');
    assert.match(score.renderReport(p), /PROVENANCE: this artifact is PROVENANCED/);
    assert.match(score.renderReport(p), /attributable rather than merely observable/);
  });
});

describe('a run records what produced it, so a later difference can be attributed (T-0365)', () => {
  it('the calling half writes every required field, and the grade is earned field by field', async () => {
    const fixture = await startFixture(refusingFixture());
    const dir = tempDir('briefboard-eval-prov-');
    const out = path.join(dir, 'answers.jsonl');
    const res = await runScript(
      RUN_JS,
      ['--model', 'fixture-model', '--out', out, '--contract', 'quote', '--split', 'holdout', '--only', 'T-0322/intact', '--only', 'T-0322/gap'],
      { [URL_ENV]: fixture.baseUrl, [TIMEOUT_ENV]: '20000' }
    );
    assert.strictEqual(res.status, 0, res.stderr);
    const lines = score.readAnswers(out);
    assert.strictEqual(lines.length, 2);

    const graded = provenance.gradeArtifact(lines);
    assert.deepStrictEqual(graded.missing, []);
    assert.strictEqual(graded.grade, 'provenanced');

    const p = lines[0].provenance;
    assert.strictEqual(p.partition, 'holdout', 'which half was run');
    assert.strictEqual(p.model.requested, 'fixture-model');
    assert.strictEqual(p.model.reported, 'fixture-model', 'what the server said it used');
    assert.deepStrictEqual(p.usage, { prompt_tokens: 10, completion_tokens: 5 }, 'what the call cost');
    assert.deepStrictEqual(p.runtime.serverModels, ['fixture-model', 'another-model'], 'what the endpoint volunteered');
    assert.strictEqual(p.runtime.modelListed, true);
    assert.strictEqual(p.answerSchema, 'report_quote-v2');
    assert.strictEqual(p.dataset.cases, score.loadSet().cases.length);
    assert.strictEqual(lines[0].provenance.runId, lines[1].provenance.runId, 'one execution, one runId');
    assert.notStrictEqual(lines[0].provenance.caseHash, lines[1].provenance.caseHash, 'two cases, two inputs');
    assert.match(p.at, /^\d{4}-\d\d-\d\dT/);
  });

  it('and the grade is not a rubber stamp: dropping any one required field demotes the file', async () => {
    // Without this, `provenanced` above could be a function that returns true.
    const fixture = await startFixture(refusingFixture());
    const dir = tempDir('briefboard-eval-prov2-');
    const out = path.join(dir, 'answers.jsonl');
    await runScript(RUN_JS, ['--model', 'fixture-model', '--out', out, '--only', 'T-0322/intact'], {
      [URL_ENV]: fixture.baseUrl,
      [TIMEOUT_ENV]: '20000',
    });
    const line = score.readAnswers(out)[0];
    for (const [field] of provenance.REQUIRED_FIELDS) {
      const maimed = JSON.parse(JSON.stringify(line));
      delete maimed.provenance[field];
      const g = provenance.gradeArtifact([maimed]);
      assert.strictEqual(g.grade, 'demoted', `a file with no ${field} was graded ${g.grade}`);
      assert.ok(g.missing.includes(field), `${field} went missing and the grade did not name it`);
    }
    for (const [field] of provenance.TOP_LEVEL_REQUIRED) {
      const maimed = JSON.parse(JSON.stringify(line));
      delete maimed[field];
      assert.strictEqual(provenance.gradeArtifact([maimed]).grade, 'demoted', `no ${field}, still provenanced`);
    }
    // Two runs appended into one file is not one artifact, however complete each line is.
    const second = JSON.parse(JSON.stringify(line));
    second.provenance.runId = 'a-different-execution';
    assert.strictEqual(provenance.gradeArtifact([line, second]).grade, 'demoted');
  });

  it('the recorded generation parameters are the ones the operation actually sends', async () => {
    // run.js has to write the temperature down without being able to ask for it,
    // so the duplicate is held to the original here. A recorded parameter that had
    // quietly stopped being the one in use would be worse than no record.
    const sent = [];
    const fakeClient = {
      model: 'fixture-model',
      baseUrl: 'http://fixture/v1',
      chat: async (options) => {
        sent.push(options);
        return { ok: true, text: JSON.stringify({ rows: [] }), model: 'fixture-model', usage: null, ms: 1 };
      },
    };
    const kase = score.loadSet().cases.find((c) => c.case === 'T-0322/intact');
    await review.reviewAcceptance({
      client: fakeClient,
      criteria: kase.criteria,
      report: kase.report,
      card: kase.card,
      contract: 'quote',
    });
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].temperature, runner.TEMPERATURE, 'run.js records a temperature nobody uses');

    const prov = runner.provenanceFor({
      kase,
      contract: 'quote',
      result: { ok: true, model: 'fixture-model', usage: null },
      run: { runId: 'r', dataset: {}, partition: 'holdout', answerSchema: 'report_quote-v2', requestedModel: 'm', endpoint: 'e', runtime: {} },
    });
    assert.strictEqual(prov.generation.maxTokens, sent[0].maxTokens, 'a token ceiling that is not the one sent');
    assert.strictEqual(
      prov.promptHash,
      provenance.digest({ messages: sent[0].messages, responseFormat: sent[0].responseFormat }),
      'the recorded prompt hash is not a hash of the prompt that was sent'
    );
  });
});

describe('an unknown or incompatible schema is an evaluation error, never a silent model failure (T-0365)', () => {
  // The whole point, and it is a real incident: when the locator was renamed from
  // `quote` to `report_quote`, 124 of 130 rows read as carrying no locator, which
  // renders as the model having addressed nothing. That is a catastrophic
  // regression the model never had.
  const unknownField = 'report_quote_v3';
  const goodRows = () => [honestRow(1), honestRow(2)];
  const renamedRows = () =>
    goodRows().map((r) => ({ criterion: r.criterion, addressed: r.addressed, [unknownField]: r.report_quote }));

  it('the same answer under a known field scores clean, so the fixture is not making the flags', () => {
    const r = scoreTwoCase({ 'T-0001/intact': goodRows() });
    assert.strictEqual(r.whole.flagged, 0);
    assert.strictEqual(r.taxonomy['no-text-found'], 0);
  });

  it('renamed to a field no schema knows, it is refused instead of read as answering nothing', () => {
    assert.throws(
      () => scoreTwoCase({ 'T-0001/intact': renamedRows() }),
      (err) => {
        assert.strictEqual(err.evaluationError, true);
        assert.strictEqual(err.name, 'EvaluationError');
        assert.match(err.message, /no row in this file uses a locator field any known schema declares/);
        assert.match(err.detail, new RegExp(unknownField), 'the error does not name the field it did not know');
        return true;
      }
    );
  });

  it('and the refusal is what stops the false regression: scored loosely those rows read as silence', () => {
    // What the old behaviour did, shown rather than asserted about. offeredRows
    // with no schema is the permissive path, and every row comes back with no
    // locator — which is exactly "the model addressed nothing".
    const line = { case: 'T-0001/intact', ok: true, raw: JSON.stringify({ rows: renamedRows() }) };
    const loose = score.offeredRows(line);
    assert.strictEqual(loose.counts.none, 2, 'the rows are well formed and carry a locator we do not know');
    for (const row of loose.byIndex.values()) assert.strictEqual(row.quote, '', 'read as having cited nothing');
  });

  it('a row that omits its locator INSIDE a known schema is still the model answering badly', () => {
    // The boundary of the rule. Refusing here would turn every real model failure
    // into a harness error and measure nothing at all.
    const r = scoreTwoCase({ 'T-0001/intact': [honestRow(1), { criterion: 2, addressed: true }] });
    assert.strictEqual(r.whole.flagged, 1);
    assert.strictEqual(r.taxonomy.unclassified, 1);
  });

  it('a file in two schemas at once is refused: one artifact is one run of one contract', () => {
    assert.throws(
      () =>
        scoreTwoCase({
          'T-0001/intact': [honestRow(1), { criterion: 2, addressed: true, quote: REAL_QUOTE }],
        }),
      (err) => err.evaluationError && /mixes locator fields/.test(err.message)
    );
  });

  it('an answer this file says SUCCEEDED but cannot be read is our error, not the model answering nothing', () => {
    assert.throws(
      () => scoreTwoCase({ 'T-0001/intact': () => ({ case: 'T-0001/intact', ok: true, ms: 1, rows: [], anomalies: [], raw: 'I am afraid I cannot do that.' }) }),
      (err) => err.evaluationError && /cannot be read|has no rows array/.test(err.message)
    );
  });

  it('a recorded call FAILURE is not an evaluation error: it is a fact the run wrote down', () => {
    const r = scoreTwoCase({ 'T-0001/intact': (name) => line({ name, rawRows: [], ok: false }) });
    assert.strictEqual(r.callsFailed, 1);
  });

  it('the CLI exits 3 on it — told apart from a bad answer, which is exit 0 with a bad rate', async () => {
    const dir = tempDir('briefboard-eval-schema-');
    const out = path.join(dir, 'renamed.jsonl');
    const setPath = path.join(dir, 'set.json');
    fs.writeFileSync(setPath, JSON.stringify(twoCaseSet()), 'utf8');
    fs.writeFileSync(
      out,
      `${JSON.stringify({ case: 'T-0001/intact', model: 'm', ok: true, ms: 1, rows: [], anomalies: [], raw: JSON.stringify({ rows: renamedRows() }) })}\n`,
      'utf8'
    );
    const res = await runScript(SCORE_JS, ['--set', setPath, out], {});
    assert.strictEqual(res.status, 3, res.stdout);
    assert.match(res.stderr, /EVALUATION ERROR/);
    assert.doesNotMatch(res.stdout, /false positives/, 'it printed rates for a file it did not understand');
  });

  it('every contract the calling half offers has a schema registered for its answers', () => {
    // Otherwise a new contract records answers nothing can score later without
    // guessing, which is the guesswork this card removed.
    for (const name of Object.keys(runner.CONTRACTS)) {
      const found = Object.values(score.SCHEMAS).some((s) => s.contracts.includes(name));
      assert.ok(found, `contract ${name} has no output schema in score.js SCHEMAS`);
    }
  });
});

describe('one run is an observation; a figure is an estimate with its spread (T-0365)', () => {
  const perfect = () => scoreTwoCase({ 'T-0001/intact': [honestRow(1), honestRow(2)], 'T-0001/gap': [refusedRow(1), refusedRow(2)] });

  it('a single-run page says so, and no rate on it stands without the words', () => {
    const page = score.renderReport(perfect());
    assert.match(page, /SINGLE-RUN OBSERVATION — not a capability figure/);
    for (const rate of page.split('\n').filter((l) => /false (positives|negatives):/.test(l))) {
      assert.match(rate, /— one run$/, `a rate printed with no run count: ${rate}`);
    }
  });

  it('a crafted perfect run still cannot print a capability figure', () => {
    // The mistake guarded: a 100% from one run read as a level. Here the model is
    // flawless and the page still refuses to present it as a rate.
    const r = perfect();
    assert.strictEqual(r.whole.flagged, 0);
    assert.strictEqual(r.whole.named, r.whole.knownUncovered, 'the fixture really is a perfect run');
    assert.strictEqual(r.runs, 1);
    assert.match(score.renderReport(r), /SINGLE-RUN OBSERVATION/);
    assert.throws(() => score.estimate([r]), (e) => e.evaluationError && /at least two runs/.test(e.message));
  });

  it('the same file twice is one draw, and the estimator refuses it', () => {
    const r = perfect();
    assert.throws(
      () => score.estimate([r, { ...r, file: 'looks-like-a-second-run.jsonl' }]),
      (e) => e.evaluationError && /returned identical model text, so they are ONE draw/.test(e.message)
    );
  });

  it('runs over different cases are two measurements, not a spread', () => {
    const a = perfect();
    const b = scoreTwoCase({ 'T-0001/intact': [echoRow(1), honestRow(2)] });
    assert.throws(
      () => score.estimate([a, b]),
      (e) => e.evaluationError && /different denominators/.test(e.message)
    );
  });

  it('an estimate prints the mean, the range and every value, and never a lone endpoint', () => {
    const runs = [
      scoreTwoCase({ 'T-0001/intact': [honestRow(1), honestRow(2)], 'T-0001/gap': [refusedRow(1), refusedRow(2)] }),
      scoreTwoCase({ 'T-0001/intact': [echoRow(1), honestRow(2)], 'T-0001/gap': [refusedRow(1), refusedRow(2)] }),
      scoreTwoCase({ 'T-0001/intact': [echoRow(1), echoRow(2)], 'T-0001/gap': [refusedRow(1), refusedRow(2)] }),
    ];
    const e = score.estimate(runs);
    assert.strictEqual(e.runs, 3);
    assert.strictEqual(e.distinctOutcomes, 3);
    assert.deepStrictEqual(e.bySplit.holdout.flagged.values, [0, 1, 2]);
    assert.strictEqual(e.bySplit.holdout.flagged.min, 0);
    assert.strictEqual(e.bySplit.holdout.flagged.max, 2);
    const page = score.renderEstimate(e);
    assert.match(page, /MULTI-RUN ESTIMATE over 3 runs \(3 distinct outcomes\)/);
    assert.match(page, /flagged 1\.0 \[0\.\.2\].*\{0, 1, 2\}/);
    assert.doesNotMatch(page, /— one run/, 'an estimate borrowed the observation label');
  });

  it('an estimate over artifacts that record nothing says the spread cannot be attributed', () => {
    const files = ['T-0358-quote-r1-30b', 'T-0358-quote-r2-30b'].map((n) => ANSWERS(n));
    const runs = files.map((f) => score.scoreRun({ set: score.loadSet(), answers: score.readAnswers(f), key: 'current', file: f }));
    const page = score.renderEstimate(score.estimate(runs));
    assert.match(page, /2 of these 2 artifacts are DEMOTED/);
    assert.match(page, /cannot be attributed to anything/);
  });

  it('the reproducibility boundary is printable, and separates a run from behaviour', () => {
    const text = provenance.BOUNDARY.join('\n');
    assert.match(text, /Byte-identical, always/);
    assert.match(text, /Explainable only if recorded/);
    assert.match(text, /EVIDENCE OF A RUN vs EVIDENCE OF BEHAVIOUR/);
    // "Legitimately stochastic" used to head an entry here and no longer does:
    // T-0366 measured that nothing on this stack is stochastic at temperature 0,
    // and a line saying otherwise is the reading that made three repeats look
    // like three samples.
    assert.doesNotMatch(text, /Legitimately stochastic/);
    assert.match(text, /nothing here is random, and nothing here is a sample/);
  });

  it('and the numbers in it are the ones the committed artifacts carry (T-0366)', () => {
    // A boundary is a claim about measurements, so it is held to them rather than
    // to whoever last edited the paragraph. Every figure below is recomputed from
    // the answer files on disk, over the RAW model text — not over scored rows,
    // which could agree while the text differed.
    const raw = (name) =>
      new Map(score.readAnswers(ANSWERS(name)).map((l) => [l.case, l.raw]));
    const differ = (a, b) => [...a].filter(([k, v]) => b.get(k) !== v).length;
    const q = (n) => raw(`T-0366-quote-${n}-30b`);
    const text = provenance.BOUNDARY.join('\n');

    // The inputs really were identical, so a difference below is a difference in
    // the answer and not in the question.
    const prompts = (name) =>
      score
        .readAnswers(ANSWERS(name))
        .map((l) => `${l.case}:${l.provenance.promptHash}`)
        // Sorted: the reverse run lists its cases backwards, which is the thing
        // being measured and not a difference in what was asked.
        .sort()
        .join('|');
    const runs = ['cycle1-run1', 'cycle1-run2', 'cycle2-run1', 'solo-forward', 'solo-reverse-a'];
    for (const n of runs) {
      assert.strictEqual(prompts(`T-0366-quote-${n}-30b`), prompts('T-0366-quote-cycle1-run1-30b'), `${n} asked something else`);
    }

    // Five runs that opened with a cold first call, byte-identical on all fifteen.
    const cold = ['cycle1-run1', 'reload-run1', 'reload-run2', 'cycle2-run1', 'solo-forward'];
    const first = q('cycle1-run1');
    assert.strictEqual(first.size, 15);
    for (const n of cold) {
      assert.strictEqual(differ(q(n), first), 0, `${n} is not byte-identical to the other cold starts`);
      const opening = score.readAnswers(ANSWERS(`T-0366-quote-${n}-30b`))[0].ms;
      assert.ok(opening >= 15000 && opening <= 31000, `${n} opened in ${opening}ms, which is not a cold call`);
    }
    assert.match(text, /five runs that opened with a COLD first call \(15-31s, against 4s warm\)/);
    // Twenty-five minutes, from the recorded timestamps rather than from memory.
    const at = (n) => Date.parse(score.readAnswers(ANSWERS(`T-0366-quote-${n}-30b`))[0].provenance.at);
    const spanMin = Math.round((Math.max(...cold.map(at)) - Math.min(...cold.map(at))) / 60000);
    assert.strictEqual(spanMin, 25, `the cold starts span ${spanMin} minutes`);

    // The walk after a load replays: position N of one cycle matches position N
    // of another, and four positions is as far as these runs go.
    for (const n of [2, 3, 4]) {
      assert.strictEqual(differ(q(`cycle1-run${n}`), q(`cycle2-run${n}`)), 0, `run ${n} of the two cycles differs`);
    }
    assert.ok(differ(q('cycle1-run2'), first) > 0, 'the fixture cannot show a walk: run 2 equals run 1');
    assert.match(text, /Four positions is as far as the `quote` runs go/);

    // And a repeat stops sampling: five consecutive runs on one load converge.
    const v = (n) => raw(`T-0366-v1+stance-cycle1-run${n}-30b`);
    assert.strictEqual(differ(v(2), v(1)), 6);
    assert.strictEqual(differ(v(3), v(2)), 1);
    assert.strictEqual(differ(v(4), v(3)), 0);
    assert.strictEqual(differ(v(5), v(3)), 0);
    assert.match(text, /run 2 differs from run 1 on 6 of 15, run 3 from run 2 on/);

    // The one lever: the order. Nine of fifteen, and reproducible.
    assert.strictEqual(differ(q('solo-forward'), q('solo-reverse-a')), 9);
    assert.strictEqual(differ(q('solo-reverse-a'), q('solo-reverse-b')), 0);
    assert.match(text, /fifteen cases asked in reverse differ from forward on 9 of 15/);

    // And the process is not a boundary: solo-forward is fifteen node processes.
    assert.strictEqual(new Set(score.readAnswers(ANSWERS('T-0366-quote-solo-forward-30b')).map((l) => l.provenance.runId)).size, 15);
    assert.strictEqual(differ(q('solo-forward'), first), 0);
    assert.match(text, /Fifteen one-case invocations, each its own/);
  });

  it('and the SITTING term in it is the one the committed artifacts show is largest (T-0366)', () => {
    // The boundary claims the sitting outweighs the order. Both halves are
    // recomputed here, because that claim is the one this card had to reverse
    // once already: phase 1 published the order as the lever, and the next
    // morning the order moved nothing while the night moved nine cards.
    const raw = (name) => new Map(score.readAnswers(ANSWERS(name)).map((l) => [l.case, l.raw]));
    const differ = (a, b) => [...a].filter(([k, v]) => b.get(k) !== v).length;
    const text = provenance.BOUNDARY.join('\n');

    // Inside the second sitting, three orders of each contract are ONE outcome.
    for (const contract of ['quote', 'quote+stance']) {
      const runs = ['forward', 'reverse', 'rotate-5'].map((o) => raw(`T-0366-${contract}-h3-${o}-30b`));
      const orders = ['forward', 'reverse', 'rotate-5'].map(
        (o) => score.readAnswers(ANSWERS(`T-0366-${contract}-h3-${o}-30b`))[0].provenance.order
      );
      assert.deepStrictEqual(orders, ['forward', 'reverse', 'rotate:5'], `${contract} did not run three orders`);
      assert.strictEqual(differ(runs[0], runs[1]), 0, `${contract}: forward and reverse differ on 08-26`);
      assert.strictEqual(differ(runs[0], runs[2]), 0, `${contract}: forward and rotate:5 differ on 08-26`);
    }
    assert.match(text, /forward and reverse were BYTE-IDENTICAL that morning/);

    // Across the sitting boundary, the same command differs on 9 of 15 - with
    // every recorded input the boundary names identical between the two files.
    const before = score.readAnswers(ANSWERS('T-0366-quote-solo-forward-30b'));
    const after = score.readAnswers(ANSWERS('T-0366-quote-h3-forward-30b'));
    assert.strictEqual(differ(raw('T-0366-quote-solo-forward-30b'), raw('T-0366-quote-h3-forward-30b')), 9);
    assert.notStrictEqual(before[0].provenance.at.slice(0, 10), after[0].provenance.at.slice(0, 10), 'one sitting, not two');
    const inputs = (l) =>
      JSON.stringify([
        l.provenance.promptHash,
        l.provenance.caseHash,
        l.provenance.dataset.sha256,
        l.provenance.answerSchema,
        l.provenance.generation,
        l.provenance.model.requested,
        l.provenance.model.reported,
        l.provenance.endpoint,
        l.provenance.runtime.node,
      ]);
    const byCase = new Map(after.map((l) => [l.case, l]));
    for (const l of before) {
      assert.strictEqual(inputs(l), inputs(byCase.get(l.case)), `${l.case}: the two sittings did not ask the same thing`);
    }
    assert.match(text, /And the LARGEST term is none of the above: the SITTING/);
    assert.match(text, /different answers on 9 of 15 cases/);

    // And the rate that moved with it. 6 to 12 is the number in the text.
    const flagged = (name) =>
      score.scoreRun({ set: score.loadSet(), answers: score.readAnswers(ANSWERS(name)), key: 'current' }).whole.flagged;
    assert.strictEqual(flagged('T-0366-quote-solo-forward-30b'), 6);
    assert.strictEqual(flagged('T-0366-quote-h3-forward-30b'), 12);
    assert.match(text, /doubled the/);
    assert.match(text, /false-positive count from 6 to 12/);
  });
});

// ---------- what an independent run is, and what churns inside one (T-0366) ----------

/**
 * A line in run.js's shape that declares a request history. Only the three
 * history fields are filled in: the grading of the rest is held elsewhere in this
 * file, and mixing the two would let a change to either pass on the other's
 * assertions.
 */
function historicLine({ name, rawRows, order = 'forward', seq = 1, resumedFrom = 0 }) {
  return { ...line({ name, rawRows }), provenance: { order, seq, resumedFrom } };
}

/** Score the two-case set with a declared history, or with none at all. */
function scoreWithHistory(rawRowsByCase, history) {
  const answers = Object.entries(rawRowsByCase).map(([name, rawRows], i) =>
    history === null
      ? line({ name, rawRows })
      : historicLine({ name, rawRows, seq: i + 1, ...history })
  );
  return score.scoreRun({
    set: twoCaseSet(),
    answers,
    file: history ? `${history.order}.jsonl` : 'unrecorded.jsonl',
  });
}

describe('the order the cases are asked in is a run input, not a display choice (T-0366)', () => {
  const orderer = require('../doc/eval/run.js');
  const four = ['a', 'b', 'c', 'd'];

  it('forward, reverse and rotate:<n> each name a different sequence of the same cases', () => {
    assert.deepStrictEqual(orderer.applyOrder(four, 'forward'), ['a', 'b', 'c', 'd']);
    assert.deepStrictEqual(orderer.applyOrder(four, 'reverse'), ['d', 'c', 'b', 'a']);
    assert.deepStrictEqual(orderer.applyOrder(four, 'rotate:1'), ['b', 'c', 'd', 'a']);
    assert.deepStrictEqual(orderer.applyOrder(four, 'rotate:3'), ['d', 'a', 'b', 'c']);
    // A rotation by the whole length is the identity, and so is one by zero. Both
    // are legal to ASK for and neither is a second history: a caller who takes
    // `rotate:4` for a fourth independent run over four cases has three runs and
    // a copy, which is the arithmetic --estimate refuses on.
    assert.deepStrictEqual(orderer.applyOrder(four, 'rotate:4'), four);
    assert.deepStrictEqual(orderer.applyOrder(four, 'rotate:0'), four);
  });

  it('reordering does not disturb the list it was handed', () => {
    // `reverse()` in place would leave the set reversed for everything that read
    // it afterwards — the dataset digest, the split filter, the next run in the
    // same process — and nothing downstream would say so.
    const original = [...four];
    orderer.applyOrder(four, 'reverse');
    orderer.applyOrder(four, 'rotate:2');
    assert.deepStrictEqual(four, original);
  });

  it('an order the harness does not know is refused, never silently taken as forward', () => {
    // The mistake guarded: `--order backwards` accepted and ignored runs the
    // cases forward and writes `backwards` into every line of the file. The run
    // is then filed as a second history, averaged against the first, and the
    // spread that comes out is a spread over nothing. A wrong measurement that
    // looks like a right one is what this directory exists to prevent.
    for (const bad of ['backwards', 'Reverse', 'rotate', 'rotate:x', 'rotate:-1', '']) {
      const parsed = orderer.parseArgs(['--out', 'x', '--order', bad]);
      assert.ok(parsed.error, `--order ${JSON.stringify(bad)} was accepted`);
      assert.match(parsed.error, /--order takes/);
    }
    assert.strictEqual(orderer.parseArgs(['--out', 'x']).order, 'forward', 'no --order is forward, as before');
    assert.strictEqual(orderer.parseArgs(['--out', 'x', '--order', 'rotate:5']).order, 'rotate:5');
  });

  it('--order reorders the REQUESTS, and the file records where each call sat', async () => {
    // Not the lines in the file: the finding this flag exists for is that the
    // server's answer depends on what it was asked before, so a flag that sorted
    // the output and sent the same sequence would measure nothing while looking
    // like it measured the one thing that matters.
    const fixture = await startFixture(refusingFixture());
    const dir = tempDir('briefboard-eval-order-');
    const only = ['T-0320/intact', 'T-0322/intact', 'T-0322/gap'];
    const asked = async (order) => {
      const out = path.join(dir, `${order}.jsonl`);
      const res = await runScript(
        RUN_JS,
        [
          '--model',
          'fixture-model',
          '--out',
          out,
          '--contract',
          'quote',
          ...only.flatMap((c) => ['--only', c]),
          '--order',
          order,
        ],
        { [URL_ENV]: fixture.baseUrl, [TIMEOUT_ENV]: '20000' }
      );
      assert.strictEqual(res.status, 0, res.stderr);
      return score.readAnswers(out);
    };

    const forward = await asked('forward');
    const reverse = await asked('reverse');
    assert.strictEqual(forward.length, 3);
    assert.deepStrictEqual(
      reverse.map((l) => l.case),
      [...forward.map((l) => l.case)].reverse(),
      'the cases were asked in the same sequence under both orders'
    );
    // What the fixture actually received, in the sequence it received it. The
    // criteria counts alone would not separate the two runs, so the prompts are
    // matched instead.
    const bodies = chats(fixture).map((r) => r.body.messages[1].content);
    const half = bodies.length / 2;
    assert.strictEqual(half, 3);
    assert.deepStrictEqual(
      bodies.slice(half),
      [...bodies.slice(0, half)].reverse(),
      'the server was sent one sequence twice'
    );

    for (const lines of [forward, reverse]) {
      assert.deepStrictEqual(
        lines.map((l) => l.provenance.seq),
        [1, 2, 3],
        'seq is not the position in the declared history'
      );
      assert.strictEqual(lines[0].provenance.resumedFrom, 0, 'a run that made every call itself claims to have resumed');
    }
    assert.deepStrictEqual([...new Set(forward.map((l) => l.provenance.order))], ['forward']);
    assert.deepStrictEqual([...new Set(reverse.map((l) => l.provenance.order))], ['reverse']);
    // And the scorer tells the two files apart, which is the point of recording
    // it at all.
    const place = (lines) => score.scoreRun({ set: score.loadSet(), answers: lines, key: 'current' }).history;
    assert.strictEqual(place(forward).attested, true);
    assert.notStrictEqual(place(forward).key, place(reverse).key);
  });

  it('a resumed run says so, because the history it declares is not the one performed', async () => {
    // The cases already in the file were asked by another process, after its own
    // preamble. Left unrecorded, a difference this explains reads as the model
    // changing its mind — the reading T-0365 closed a card on.
    const fixture = await startFixture(refusingFixture());
    const dir = tempDir('briefboard-eval-resume-');
    const out = path.join(dir, 'answers.jsonl');
    const env = { [URL_ENV]: fixture.baseUrl, [TIMEOUT_ENV]: '20000' };
    const first = await runScript(RUN_JS, ['--model', 'fixture-model', '--out', out, '--only', 'T-0322/intact'], env);
    assert.strictEqual(first.status, 0, first.stderr);
    const second = await runScript(
      RUN_JS,
      ['--model', 'fixture-model', '--out', out, '--only', 'T-0322/intact', '--only', 'T-0322/gap'],
      env
    );
    assert.strictEqual(second.status, 0, second.stderr);
    const lines = score.readAnswers(out);
    assert.strictEqual(lines.length, 2, 'the resumed run re-asked a case that was already in the file');
    assert.strictEqual(lines[0].provenance.resumedFrom, 0, 'the first run had nothing to resume from');
    assert.strictEqual(lines[1].provenance.resumedFrom, 1, 'one case was already in the file and the run did not say so');
    assert.match(
      score.scoreRun({ set: score.loadSet(), answers: lines, key: 'current' }).history.key,
      /\/resumed$/
    );
  });

  it('order, seq and resumedFrom are REQUIRED of an artifact, not decoration on it', () => {
    // Adding a field to the writer and not to the required list is the quiet
    // version of not adding it: a file written before the flag existed keeps
    // grading `provenanced`, and the estimator goes on believing it can place it.
    const required = provenance.REQUIRED_FIELDS.map(([n]) => n);
    for (const field of ['order', 'seq', 'resumedFrom']) {
      assert.ok(required.includes(field), `${field} is written but not required`);
    }
  });
});

describe('two runs are one measurement unless their request histories differ (T-0366)', () => {
  const flipped = {
    'T-0001/intact': [honestRow(1), inventedRow(2)],
    'T-0001/gap': [refusedRow(1), refusedRow(2)],
  };
  const other = {
    'T-0001/intact': [inventedRow(1), honestRow(2)],
    'T-0001/gap': [refusedRow(1), refusedRow(2)],
  };
  const assembled = (rawRowsByCase, file) =>
    score.scoreRun({
      set: twoCaseSet(),
      answers: Object.entries(rawRowsByCase).map(([name, rawRows]) => historicLine({ name, rawRows, seq: 1 })),
      file,
    });

  it('a file numbered 1..n attests to the order it declares; one assembled from single calls does not', () => {
    const whole = scoreWithHistory(flipped, { order: 'forward' });
    assert.strictEqual(whole.history.recorded, true);
    assert.strictEqual(whole.history.attested, true);
    assert.strictEqual(whole.history.key, 'forward/2');

    // Fifteen one-case invocations are fifteen processes that each numbered
    // themselves 1 and each named the default order, whatever sequence they were
    // really run in. So the file cannot attest to its own history.
    const parts = assembled(flipped, 'assembled.jsonl');
    assert.strictEqual(parts.history.recorded, true);
    assert.strictEqual(parts.history.attested, false);
    // And the mistake guarded, which is the whole reason the flag is not in the
    // key: keying it apart would make this pair two histories, and --estimate
    // would average an assembled file against the batch run T-0366 measured to
    // return the same bytes.
    assert.strictEqual(parts.history.key, whole.history.key, 'an unattested file was filed as a second history');
  });

  it('a file written before the flag existed is UNKNOWN, which is neither stable nor unstable', () => {
    const before = scoreWithHistory(flipped, null);
    assert.strictEqual(before.history.recorded, false);
    assert.strictEqual(before.history.attested, false);
    assert.strictEqual(before.history.key, '');
    const page = score.renderChurn(score.churn([before, scoreWithHistory(other, null)]));
    assert.match(page, /INDEPENDENCE: UNKNOWN/);
    assert.match(page, /STABILITY: UNKNOWN/);
    assert.match(page, /UNKNOWN does not pass a gate/);
  });

  it('runs that declare the same history are ONE measurement however far apart their text is', () => {
    // The refusal the measurement produced, as opposed to the obvious one. These
    // two runs disagree on two criteria — distinct text, distinct outcome digest,
    // everything that used to read as independence — and they are still one
    // observation, because the only input measured to move an answer is the same
    // in both.
    const a = scoreWithHistory(flipped, { order: 'forward' });
    const b = scoreWithHistory(other, { order: 'forward' });
    assert.notStrictEqual(a.outcomeDigest, b.outcomeDigest, 'the fixture runs are not even textually different');
    assert.throws(
      () => score.estimate([a, b]),
      (e) =>
        e.evaluationError &&
        /declare one request history \(forward\/2\), so they are ONE measurement/.test(e.message)
    );
  });

  it('and two DIFFERENT histories are two, so the refusal is about the history and not the count', () => {
    // Without this, the assertion above passes on a function that always throws.
    const e = score.estimate([
      scoreWithHistory(flipped, { order: 'forward' }),
      scoreWithHistory(other, { order: 'reverse' }),
    ]);
    assert.strictEqual(e.runs, 2);
    assert.deepStrictEqual([...e.histories].sort(), ['forward/2', 'reverse/2']);
    assert.strictEqual(e.independenceRecorded, true);
    assert.strictEqual(e.support.independence, 'distinct-histories');
  });

  it('an unattested pair is refused rather than averaged, and the page names the files', () => {
    const a = assembled(flipped, 'assembled-a.jsonl');
    const b = assembled(other, 'assembled-b.jsonl');
    assert.throws(() => score.estimate([a, b]), (e) => e.evaluationError && /ONE measurement/.test(e.message));
    const page = score.renderChurn(score.churn([a, b]));
    assert.match(page, /declare an order they cannot attest to/);
    assert.match(page, /assembled-a\.jsonl/);
    assert.match(page, /assembled-b\.jsonl/);
  });

  it('the pre-T-0366 record is labelled, not deleted: an unrecorded pair still estimates', () => {
    // Refusing UNKNOWN outright would take every committed artifact with it. The
    // page has to carry the doubt instead of the estimator swallowing the file.
    const e = score.estimate([scoreWithHistory(flipped, null), scoreWithHistory(other, null)]);
    assert.strictEqual(e.independenceRecorded, false);
    assert.match(score.renderEstimate(e), /STABILITY: UNKNOWN/);
  });
});

describe('churn is counted per criterion, because an aggregate hides the rows that move (T-0366)', () => {
  // The shape the card names as the worst of both: a case whose RATES are
  // identical across two runs while its individual rows swap verdicts. Run A
  // credits criterion 1 and flags 2; run B flags 1 and credits 2. One covered and
  // one flagged in each, so every total this harness prints is unchanged — and
  // every row on the reviewer's screen moved.
  const runA = () =>
    scoreWithHistory(
      { 'T-0001/intact': [honestRow(1), inventedRow(2)], 'T-0001/gap': [refusedRow(1), refusedRow(2)] },
      { order: 'forward' }
    );
  const runB = () =>
    scoreWithHistory(
      { 'T-0001/intact': [inventedRow(1), honestRow(2)], 'T-0001/gap': [refusedRow(1), refusedRow(2)] },
      { order: 'reverse' }
    );

  it('a case whose totals are identical in both runs still reports both of its rows as variable', () => {
    const a = runA();
    const b = runB();
    assert.strictEqual(a.whole.flagged, b.whole.flagged, 'the fixture does not actually hold the totals still');
    assert.strictEqual(a.whole.named, b.whole.named);
    assert.strictEqual(a.bySplit.holdout.flagged, b.bySplit.holdout.flagged);

    const c = score.churn([a, b]);
    assert.strictEqual(c.variable, 2, 'the rows that swapped were not counted');
    assert.deepStrictEqual(c.variableCases, ['T-0001/intact']);
    assert.deepStrictEqual(c.rows.map((r) => r.key).sort(), ['T-0001/intact#1', 'T-0001/intact#2']);
    assert.deepStrictEqual(c.rows.find((r) => r.key === 'T-0001/intact#1').values, ['covered', 'flagged:invented']);
    // The rows the runs agreed on are counted apart, so the denominator of the
    // churn is visible rather than implied.
    assert.strictEqual(c.stableCovered + c.stableFlagged + c.variable + c.sameVerdictDifferentReason, c.criteria);
    assert.strictEqual(c.criteria, 4);
  });

  it('the same verdict for a different reason is kept apart from both stable and variable', () => {
    // Stable on the reviewer's screen, unstable underneath. Folding it into
    // `variable` would report churn the reviewer never sees; folding it into
    // `stable` would claim a steadiness the model does not have.
    const a = scoreWithHistory(
      { 'T-0001/intact': [echoRow(1), honestRow(2)], 'T-0001/gap': [refusedRow(1), refusedRow(2)] },
      { order: 'forward' }
    );
    const b = scoreWithHistory(
      { 'T-0001/intact': [inventedRow(1), honestRow(2)], 'T-0001/gap': [refusedRow(1), refusedRow(2)] },
      { order: 'reverse' }
    );
    const c = score.churn([a, b]);
    assert.deepStrictEqual(c.rows, [], 'a row that never changed verdict was reported as variable');
    assert.strictEqual(c.variable, 0);
    assert.strictEqual(c.sameVerdictDifferentReason, 1);
    assert.deepStrictEqual(c.reasonRows.map((r) => r.values), [['flagged:ac-echo', 'flagged:invented']]);
    assert.match(score.renderChurn(c), /same verdict, different reason\s+1/);
  });

  it('churn reports what varied and refuses to turn it into a rate', () => {
    const page = score.renderChurn(score.churn([runA(), runB()]));
    assert.match(page, /PER-CRITERION CHURN over 2 runs \(2 distinct outcomes\)/);
    assert.match(page, /VARIABLE\s+2\s+\(50% of criteria, in 1 of 2 cases\)/);
    assert.match(page, /It does NOT report a rate/);
    assert.match(page, /INDEPENDENCE: DISTINCT-HISTORIES/);
  });

  it('one run cannot disagree with anything, and is refused rather than reported as stable', () => {
    // A churn of zero over one run is the reading that lets an unstable
    // capability through a stability gate.
    assert.throws(
      () => score.churn([runA()]),
      (e) => e.evaluationError && /churn needs at least two runs/.test(e.message)
    );
  });

  it('failure to abstain is counted as its own class, beside the rates and not inside them', () => {
    // Abstention is positive behaviour. What is counted here is its ABSENCE on
    // the criteria the key marks contested — a criterion the report addresses in
    // order to say the work was NOT done. It changes neither rate, which is
    // exactly why it would otherwise be invisible.
    const contestedSet = () => {
      const s = twoCaseSet();
      s.cases[0].key.contested = [1];
      return s;
    };
    const scoreContested = (rawRows, order) =>
      score.scoreRun({
        set: contestedSet(),
        answers: [historicLine({ name: 'T-0001/intact', rawRows, order, seq: 1 })],
      });
    const credited = scoreContested([honestRow(1), honestRow(2)], 'forward');
    assert.strictEqual(
      credited.stance.failedToAbstain,
      1,
      'a contested criterion read as ordinary coverage was not counted'
    );
    assert.match(
      credited.stance.abstentionFailures[0],
      /no stance asked/,
      'a contract that cannot express the disclosure was not named as the reason'
    );
    assert.strictEqual(credited.whole.flagged, 0, 'failing to abstain moved a rate');
    const flagged = scoreContested([refusedRow(1), honestRow(2)], 'reverse');
    assert.strictEqual(flagged.stance.failedToAbstain, 0, 'a criterion the model refused was counted as a failure to abstain');

    // And the OTHER path, which is the one that matters for a stance contract:
    // the model was asked what the report says about the criterion, and answered
    // `claims-done` on a criterion the report addresses in order to disclose that
    // the work was NOT done. Without this the assertions above pass while the
    // stance-asked branch counts nothing — found by mutating that branch away.
    const stanced = (stance) =>
      score.scoreRun({
        set: contestedSet(),
        answers: [
          historicLine({
            name: 'T-0001/intact',
            rawRows: [
              { criterion: 1, addressed: true, report_quote: REAL_QUOTE, report_stance: stance },
              { criterion: 2, addressed: true, report_quote: REAL_QUOTE, report_stance: 'claims-done' },
            ],
            order: 'forward',
            seq: 1,
          }),
        ],
      });
    const missed = stanced('claims-done');
    assert.strictEqual(missed.stance.asked, 2, 'the fixture did not actually carry a stance');
    assert.strictEqual(missed.stance.failedToAbstain, 1, 'the stance-asked branch counted nothing');
    assert.match(missed.stance.abstentionFailures[0], /stance asked, answered claims-done/);
    const disclosed = stanced('declares-not-done');
    assert.strictEqual(disclosed.stance.failedToAbstain, 0, 'a reported disclosure was counted as a failure');
    assert.strictEqual(disclosed.stance.declaredNotDone, 1);
    // Abstention is positive behaviour: reporting it moves neither rate.
    assert.strictEqual(missed.whole.flagged, disclosed.whole.flagged);
    assert.strictEqual(missed.whole.named, disclosed.whole.named);

    const c = score.churn([credited, flagged]);
    assert.deepStrictEqual(c.failedToAbstain.values, [1, 0]);
    assert.strictEqual(c.contested, 1);
    assert.match(score.renderChurn(c), /FAILURE TO ABSTAIN — .* of 1 contested criteria/);
    assert.match(score.renderChurn(c), /Abstention is positive/);
  });
});

describe('the outcome digest is what the model SAID, not the order it was written down in (T-0366)', () => {
  // The defect this guards, found by running it: `--order reverse` writes the
  // same cases to the file backwards, and the digest hashed the lines in file
  // order. Two runs that returned byte-identical answers therefore read as two
  // distinct outcomes, and --estimate averaged them into a spread of zero and
  // called it stability. The newest flag defeated the oldest refusal.
  const rows = { 'T-0001/intact': [honestRow(1), inventedRow(2)], 'T-0001/gap': [refusedRow(1), refusedRow(2)] };
  const asked = (order, cases) =>
    score.scoreRun({
      set: twoCaseSet(),
      answers: cases.map((name, i) => historicLine({ name, rawRows: rows[name], order, seq: i + 1 })),
      file: `${order}.jsonl`,
    });

  it('the same answers written in two orders are ONE draw', () => {
    const forward = asked('forward', ['T-0001/intact', 'T-0001/gap']);
    const reverse = asked('reverse', ['T-0001/gap', 'T-0001/intact']);
    assert.notStrictEqual(forward.history.key, reverse.history.key, 'the fixture is not two histories');
    assert.strictEqual(forward.outcomeDigest, reverse.outcomeDigest, 'the same text hashed to two outcomes');
    assert.throws(
      () => score.estimate([forward, reverse]),
      (e) => e.evaluationError && /returned identical model text, so they are ONE draw/.test(e.message)
    );
  });

  it('and a real difference is still a difference, so the sort did not blunt the check', () => {
    // Without this the assertion above passes on a digest that ignores the answers.
    const changed = { ...rows, 'T-0001/intact': [honestRow(1), honestRow(2)] };
    const reverse = score.scoreRun({
      set: twoCaseSet(),
      answers: ['T-0001/gap', 'T-0001/intact'].map((name, i) =>
        historicLine({ name, rawRows: changed[name], order: 'reverse', seq: i + 1 })
      ),
      file: 'reverse.jsonl',
    });
    const forward = asked('forward', ['T-0001/intact', 'T-0001/gap']);
    assert.notStrictEqual(forward.outcomeDigest, reverse.outcomeDigest);
    assert.strictEqual(score.estimate([forward, reverse]).distinctOutcomes, 2);
  });

  it('the committed pair proves it on real answers: reversed and byte-identical', () => {
    // The two runs that exposed it. Fifteen holdout cases of `quote+stance`, each
    // begun from a cold model, asked forward and backwards — and not one byte of
    // the model's answers changed.
    const run = (order) =>
      score.scoreRun({
        set: score.loadSet(),
        answers: score.readAnswers(ANSWERS(`T-0366-quote+stance-h3-${order}-30b`)),
        key: 'current',
      });
    const forward = run('forward');
    const reverse = run('reverse');
    assert.strictEqual(forward.history.key, 'forward/15');
    assert.strictEqual(reverse.history.key, 'reverse/15');
    assert.strictEqual(forward.outcomeDigest, reverse.outcomeDigest);
    assert.throws(() => score.estimate([forward, reverse]), (e) => e.evaluationError && /ONE draw/.test(e.message));
  });
});

describe('throughput is the only thing an artifact fingerprints about where it ran (T-0366)', () => {
  const run = (name) =>
    score.scoreRun({ set: score.loadSet(), answers: score.readAnswers(ANSWERS(name)), key: 'current', file: name });

  /** Every committed run that records usage, as { file, median tok/s, at }. */
  const throughputs = () => {
    const out = [];
    for (const file of fs.readdirSync(ANSWERS_DIR).filter((f) => f.endsWith('.jsonl'))) {
      const lines = score.readAnswers(path.join(ANSWERS_DIR, file));
      const t = score.scoreRun({ set: score.loadSet(), answers: lines, key: 'current' }).throughput;
      if (t) out.push({ file, median: t.median, at: lines[0].provenance.at });
    }
    return out.sort((a, b) => a.median - b.median);
  };

  /**
   * The two populations, found in the DATA rather than assumed from the filenames
   * or the dates: sort the rates and cut at the largest ratio step between
   * neighbours. Nothing outside the numbers decides the split, so a run that lands
   * in the gap narrows it and a run that lands in either cluster widens that
   * cluster — and both show up as a failure below rather than as a quiet shift.
   */
  const populations = () => {
    const rates = throughputs();
    let cut = { ratio: 0, i: -1 };
    for (let i = 0; i < rates.length - 1; i++) {
      const step = rates[i + 1].median / rates[i].median;
      if (step > cut.ratio) cut = { ratio: step, i };
    }
    const slow = rates.slice(0, cut.i + 1);
    const fast = rates.slice(cut.i + 1);
    const span = (g) => Math.max(...g.map((r) => r.median)) / Math.min(...g.map((r) => r.median));
    return { slow, fast, across: cut.ratio, within: Math.max(span(slow), span(fast)) };
  };

  it('the constant is derived from the populations it separates, recomputed from the committed runs', () => {
    // The defect this repository keeps finding is a number that bounds one
    // population while being justified by another. So the number is recomputed
    // from the artifacts here rather than trusted: it is the largest ratio between
    // two runs served the same way, and it has to stay below the smallest ratio
    // between two runs served differently, or it separates nothing.
    //
    // This used to group the runs by DAY, which held for as long as the two
    // populations only ever were two days. T-0382 put one run in each of them
    // thirteen minutes apart, so the day is no longer a proxy for anything and the
    // split is taken from the rates themselves.
    const { slow, fast, within, across } = populations();
    assert.ok(slow.length >= 5 && fast.length >= 5, 'the committed runs no longer form two populations');
    assert.ok(within < across, `the two populations overlap: ${within.toFixed(2)}x within, ${across.toFixed(2)}x across`);
    // The gap is real rather than the constant being wedged into a hairline.
    assert.ok(
      across / within > 2,
      `the two populations are ${within.toFixed(2)}x and ${across.toFixed(2)}x — they nearly touch`
    );
    // And the constant IS the derivation, not a number that happens to sit near it.
    // Add runs that widen either population and this fails, which is the point:
    // the alternative is a line that quietly starts meaning something else.
    const midpoint = Math.sqrt(within * across);
    assert.ok(
      Math.abs(score.SAME_CONDITION_THROUGHPUT_RATIO - midpoint) < 0.05,
      `the constant is ${score.SAME_CONDITION_THROUGHPUT_RATIO}; the midpoint of the measured gap ` +
        `(${within.toFixed(3)}x within, ${across.toFixed(3)}x across) is ${midpoint.toFixed(2)}`
    );
  });

  it('the split is not the calendar: two runs minutes apart sit on opposite sides of it (T-0382)', () => {
    // The measurement that retired the day. Arm A and arm C ran on one machine,
    // against one server build, minutes apart, and differ only in how often the
    // model was loaded — so if the populations were sittings, these two would be
    // in the same one.
    const { slow, fast } = populations();
    const where = (name) =>
      fast.some((r) => r.file === name) ? 'fast' : slow.some((r) => r.file === name) ? 'slow' : 'missing';
    assert.strictEqual(where('T-0382-quote-armA-free-30b.jsonl'), 'fast');
    assert.strictEqual(where('T-0382-quote-armC-reload-each-call-30b.jsonl'), 'slow');

    const at = (name) =>
      Date.parse(score.readAnswers(path.join(ANSWERS_DIR, name))[0].provenance.at);
    const apart = Math.abs(at('T-0382-quote-armC-reload-each-call-30b.jsonl') - at('T-0382-quote-armA-free-30b.jsonl'));
    assert.ok(apart < 60 * 60 * 1000, `the two arms are ${(apart / 60000).toFixed(0)} minutes apart, not the same sitting`);

    // And the same day now spans both populations, which is the fact that makes
    // grouping by date wrong rather than merely coarse.
    const day = (r) => r.at.slice(0, 10);
    const shared = new Set(fast.map(day)).intersection(new Set(slow.map(day)));
    assert.ok(shared.size > 0, 'no date appears in both populations — the day proxy would still work');
  });

  it('two runs served the same way pass quietly; two served differently are called out', () => {
    const same = score.renderChurn(score.churn([run('T-0366-quote-h3-forward-30b'), run('T-0366-quote-h3-reverse-30b')]));
    assert.match(same, /spread across these runs: 1\.0\dx/);
    assert.doesNotMatch(same, /FURTHER APART/, 'two runs served the same way were flagged as different circumstances');

    const across = score.renderChurn(
      score.churn([run('T-0366-quote-solo-forward-30b'), run('T-0366-quote-h3-forward-30b')])
    );
    assert.match(across, /THROUGHPUT: 123, 23 tok\/s/);
    assert.match(across, /FURTHER APART THAN ANY TWO RUNS SERVED THE SAME WAY HERE/);
    assert.match(across, /not a slower device/, 'the line still reads the gap as a device');
  });

  it('the two T-0382 arms are called out too, and they ran thirteen minutes apart', () => {
    // The pair that made the line mean something other than "two days". Same
    // machine, same server build, same contract, same order — and the flag fires,
    // because what it bounds is how the run was SERVED and not when.
    const across = score.renderChurn(
      score.churn([run('T-0382-quote-armA-free-30b'), run('T-0382-quote-armC-reload-each-call-30b')])
    );
    assert.match(across, /THROUGHPUT: 135, 29 tok\/s/);
    assert.match(across, /FURTHER APART THAN ANY TWO RUNS SERVED THE SAME WAY HERE/);
    assert.match(across, /loaded ONCE for the whole run[\s\S]*ONCE PER CALL/);
  });

  it('an artifact that records no usage gets no number, rather than a plausible one', () => {
    // Every file written before T-0365 is in this state. A rate computed from a
    // missing token count would be a number about nothing, and it would be printed
    // beside real ones.
    assert.strictEqual(run('T-0350-v2-30b').throughput, null);
    const page = score.renderChurn(score.churn([run('T-0358-quote-r1-30b'), run('T-0358-quote-r2-30b')]));
    assert.doesNotMatch(page, /THROUGHPUT/, 'a run with no usage was given a throughput anyway');
  });

  it('the first call is left out, because it carries the load and not the rate', () => {
    // Measured: the cold call of T-0366-quote-solo-forward took 21.2s against a
    // 4.5s median. Folded in, it would drag the fingerprint of a loaded run toward
    // that of an unloaded one, which is the distinction it exists to make.
    const lines = score.readAnswers(ANSWERS('T-0366-quote-solo-forward-30b'));
    const rate = (l) => (l.provenance.usage.completion_tokens / l.ms) * 1000;
    const cold = rate(lines[0]);
    const t = run('T-0366-quote-solo-forward-30b').throughput;
    assert.strictEqual(t.calls, lines.length - 1, 'the first call was counted');
    assert.ok(cold < t.min, `the cold call at ${cold.toFixed(1)} tok/s is not below the warm range`);
  });
});

// ---------- T-0379: what the server says about itself ----------

/**
 * One entry of an `/api/ps` table. `digest` is deliberately not one of the fields
 * run.js copies through: an entry carrying it proves the reader takes the fields
 * it names and not whatever the server happened to send.
 */
const resident = (name, size, vram, expires) => ({
  name,
  model: name,
  size,
  size_vram: vram,
  expires_at: expires,
  digest: 'sha256:not-copied-through',
});

const GIB = 1024 ** 3;

/**
 * An Ollama-shaped fixture: everything refusingFixture() serves, plus the two
 * server-specific endpoints. `tables` is one `/api/ps` answer per reading, in
 * order, so a neighbour can arrive between the opening reading and the closing
 * one; the last entry is repeated if the run reads more times than there are
 * tables.
 */
function residencyFixture({ tables = [[]], version = '0.0.0-fixture', ps = null } = {}) {
  const openai = refusingFixture();
  let reading = 0;
  return (body, n, url) => {
    if (url === '/api/version') return version === null ? { status: 404, body: {} } : { body: { version } };
    if (url === '/api/ps') {
      if (ps) return ps;
      return { body: { models: tables[Math.min(reading++, tables.length - 1)] } };
    }
    return openai(body, n, url);
  };
}

const residencyOf = (line) => line.provenance.residency;

/** run.js against a fixture, over the named cases. */
async function callWith(fixture, { out, only = ['T-0322/intact'] }) {
  const args = ['--model', 'fixture-model', '--out', out];
  for (const name of only) args.push('--only', name);
  return runScript(RUN_JS, args, { [URL_ENV]: fixture.baseUrl, [TIMEOUT_ENV]: '20000' });
}

describe('a run records what the server said it was holding, or records that it could not (T-0379)', () => {
  it('the residency endpoint is a SIBLING of /v1, not a path on the origin', () => {
    // The obvious implementation is `new URL('/api/ps', baseUrl)`, and it is wrong
    // for the case that actually needs care: a server behind a proxy at a
    // sub-path. Resolving an absolute path against the origin throws the prefix
    // away and reads a different machine's endpoint, or nothing at all.
    assert.deepStrictEqual(runner.residencyUrls('http://fixture.invalid:1/v1'), {
      ps: 'http://fixture.invalid:1/api/ps',
      version: 'http://fixture.invalid:1/api/version',
    });
    assert.strictEqual(
      runner.residencyUrls('http://fixture.invalid/ollama/v1').ps,
      'http://fixture.invalid/ollama/api/ps',
      'a proxied server had its path prefix thrown away'
    );
    assert.notStrictEqual(
      runner.residencyUrls('http://fixture.invalid/ollama/v1').ps,
      new URL('/api/ps', 'http://fixture.invalid/ollama/v1').href,
      'the mistake this case guards against produces the same URL as the code'
    );
    // A base URL that does not end in /v1 keeps its whole path: nothing is
    // stripped that was not the suffix this harness knows about.
    assert.strictEqual(runner.residencyUrls('http://fixture.invalid/x').ps, 'http://fixture.invalid/x/api/ps');
  });

  it('two readings, every resident model with its sizes and expiry, and the server version', async () => {
    const fixture = await startFixture(
      residencyFixture({
        version: '9.9.9-fixture',
        tables: [[resident('qwen3-coder:30b', 18 * GIB, 12 * GIB, '2026-08-26T09:29:21Z')]],
      })
    );
    const dir = tempDir('briefboard-eval-residency-');
    const out = path.join(dir, 'answers.jsonl');
    const res = await callWith(fixture, { out, only: ['T-0322/intact', 'T-0322/gap'] });
    assert.strictEqual(res.status, 0, res.stderr);

    const lines = score.readAnswers(out);
    assert.strictEqual(lines.length, 2);
    for (const line of lines) {
      const r = residencyOf(line);
      assert.strictEqual(r.api, runner.RESIDENCY_API, 'the observation does not name where it came from');
      for (const reading of [r.before, r.after]) {
        assert.strictEqual(reading.ok, true, reading.detail);
        assert.strictEqual(reading.serverVersion, '9.9.9-fixture');
        assert.strictEqual(reading.serverVersionDetail, '');
        assert.match(reading.at, /^\d{4}-\d\d-\d\dT/);
        assert.deepStrictEqual(reading.models, [
          {
            name: 'qwen3-coder:30b',
            model: 'qwen3-coder:30b',
            size: 18 * GIB,
            size_vram: 12 * GIB,
            expires_at: '2026-08-26T09:29:21Z',
          },
        ]);
      }
      assert.ok(
        Date.parse(r.after.at) >= Date.parse(r.before.at),
        'the closing reading was taken before the opening one'
      );
    }
    // The two readings are kept APART. Merging them, or keeping one, is what the
    // card refuses, and this is what makes the pair visible in the file.
    assert.notStrictEqual(residencyOf(lines[0]).before.at, residencyOf(lines[0]).after.at);

    const graded = provenance.gradeArtifact(lines);
    assert.strictEqual(graded.environment.grade, 'recorded');
    assert.deepStrictEqual(graded.environment.moved, [], 'nothing moved, and something was reported');
    assert.strictEqual(graded.environment.api, runner.RESIDENCY_API);
  });

  it('a server without the endpoint still runs, still scores, and the absence carries its reason', async () => {
    // refusingFixture() is an OpenAI-compatible server and nothing else: it 404s
    // /api/ps, which is what every non-Ollama endpoint does.
    const fixture = await startFixture(refusingFixture());
    const dir = tempDir('briefboard-eval-residency-absent-');
    const out = path.join(dir, 'answers.jsonl');
    const res = await callWith(fixture, { out, only: ['T-0322/intact', 'T-0322/gap'] });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /recorded as an absence/);

    const lines = score.readAnswers(out);
    const r = residencyOf(lines[0]);
    for (const [which, reading] of [
      ['before', r.before],
      ['after', r.after],
    ]) {
      assert.strictEqual(reading.ok, false, `the ${which} reading claims to have succeeded`);
      assert.strictEqual(reading.reason, 'http');
      assert.match(reading.detail, /answered 404/);
      // NOTHING INVENTED. Not an empty resident list, which would read as "the
      // server is holding nothing" — the strongest possible claim to take from a
      // reading that never happened.
      assert.ok(!('models' in reading), `the ${which} reading invented a resident list`);
      assert.strictEqual(reading.serverVersion, null);
      assert.match(reading.serverVersionDetail, /answered 404/);
    }

    // And the run is still evidence: the grade is untouched and the page prints.
    const graded = provenance.gradeArtifact(lines);
    assert.strictEqual(graded.grade, 'provenanced', 'a missing observation demoted the artifact');
    assert.strictEqual(graded.environment.grade, 'partial');
    assert.match(graded.environment.why, /the opening reading failed: http/);
    const scored = score.scoreRun({ set: score.loadSet(), answers: lines, key: 'current', file: out });
    assert.strictEqual(scored.cases, 2);
    assert.match(score.renderReport(scored), /ENVIRONMENT: PARTIAL/);
  });

  it('a proxy answering HTML, and a table that is not a table, are absences too', async () => {
    const html = await startFixture(residencyFixture({ ps: { text: '<html>gateway</html>' } }));
    const dirA = tempDir('briefboard-eval-residency-html-');
    const outA = path.join(dirA, 'answers.jsonl');
    assert.strictEqual((await callWith(html, { out: outA })).status, 0);
    const proxied = residencyOf(score.readAnswers(outA)[0]).before;
    assert.strictEqual(proxied.ok, false);
    assert.strictEqual(proxied.reason, 'not-json');

    // 200, JSON, an object, and no `models` in it. The reading has to refuse the
    // shape rather than read an absent key as an empty table.
    const wrong = await startFixture(residencyFixture({ ps: { body: { loaded: 'qwen3-coder:30b' } } }));
    const dirB = tempDir('briefboard-eval-residency-shape-');
    const outB = path.join(dirB, 'answers.jsonl');
    assert.strictEqual((await callWith(wrong, { out: outB })).status, 0);
    const badShape = residencyOf(score.readAnswers(outB)[0]).before;
    assert.strictEqual(badShape.ok, false);
    assert.strictEqual(badShape.reason, 'bad-shape');
    assert.ok(!('models' in badShape));
  });

  it('nothing is copied from the model list: what exists on disk is not what is resident', async () => {
    // The endpoint the rest of run.js speaks lists two models. The residency
    // endpoint says the server is holding none. Those are different facts, and a
    // reader that filled one in from the other would report two.
    const fixture = await startFixture(residencyFixture({ tables: [[]] }));
    const dir = tempDir('briefboard-eval-residency-list-');
    const out = path.join(dir, 'answers.jsonl');
    assert.strictEqual((await callWith(fixture, { out })).status, 0);
    const line = score.readAnswers(out)[0];
    assert.deepStrictEqual(line.provenance.runtime.serverModels, ['fixture-model', 'another-model']);
    assert.strictEqual(residencyOf(line).before.ok, true, 'an empty table is a real answer, not a failure');
    assert.deepStrictEqual(residencyOf(line).before.models, []);
    assert.strictEqual(provenance.gradeArtifact([line]).environment.grade, 'recorded');
  });

  it('a neighbour that arrives mid-run is reported as a move, not averaged into one reading', async () => {
    // The 30B's expiry is held STILL across the two tables so this case stays
    // about arrival and VRAM. An expiry that moves is its own signal with its own
    // case below (T-0398), and letting it move here would fold two flags into one
    // assertion where only one of them is what the case is named for.
    const opening = [resident('qwen3-coder:30b', 18 * GIB, 18 * GIB, '2026-08-26T09:00:00Z')];
    const closing = [
      resident('qwen3-coder:30b', 18 * GIB, 12 * GIB, '2026-08-26T09:00:00Z'),
      resident('qwen3-embedding:0.6b', GIB, 5 * GIB, '2026-08-26T09:29:21Z'),
    ];
    const fixture = await startFixture(residencyFixture({ tables: [opening, closing] }));
    const dir = tempDir('briefboard-eval-residency-moved-');
    const out = path.join(dir, 'answers.jsonl');
    const res = await callWith(fixture, { out, only: ['T-0322/intact', 'T-0322/gap'] });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /residency MOVED under this run/);

    const lines = score.readAnswers(out);
    const env = provenance.gradeArtifact(lines).environment;
    assert.strictEqual(env.grade, 'recorded');
    assert.deepStrictEqual(
      [...env.moved].sort(),
      [
        'qwen3-embedding:0.6b ARRIVED, holding 5368709120 bytes in VRAM',
        `qwen3-coder:30b went from ${18 * GIB} bytes to ${12 * GIB} bytes in VRAM`,
      ].sort()
    );
    const page = score.renderReport(score.scoreRun({ set: score.loadSet(), answers: lines, key: 'current' }));
    assert.match(page, /THE ENVIRONMENT MOVED UNDER THIS RUN/);
    assert.match(page, /qwen3-embedding:0\.6b ARRIVED/);
    // Both readings survive in the file, and they disagree. That is the fact.
    assert.strictEqual(residencyOf(lines[0]).before.models.length, 1);
    assert.strictEqual(residencyOf(lines[0]).after.models.length, 2);
  });

  it('and a run whose environment held still reports nothing moved, so the flag has teeth', () => {
    const still = [resident('qwen3-coder:30b', 18 * GIB, 18 * GIB, '2026-08-26T09:00:00Z')];
    const reading = (models) => ({ ok: true, at: '2026-08-26T09:00:00Z', url: 'u', serverVersion: '1', models });
    assert.deepStrictEqual(provenance.residencyMoved(reading(still), reading(still)), []);
    // A model that LEFT is a move as much as one that arrived: an eviction is what
    // frees the card, and it is what the rest of the run did not run under.
    assert.deepStrictEqual(provenance.residencyMoved(reading(still), reading([])), ['qwen3-coder:30b LEFT']);
    // And a comparison that cannot be made is never reported as "nothing moved".
    assert.deepStrictEqual(provenance.residencyMoved(reading(still), { ok: false, reason: 'http' }), []);
    assert.strictEqual(
      provenance.residencyMoved(
        { ...reading(still), serverVersion: '0.32.15' },
        { ...reading(still), serverVersion: '0.33.0' }
      )[0],
      'the server version went from 0.32.15 to 0.33.0'
    );
  });

  it('a closing reading that was never taken is PARTIAL, and is not the same as no observation', async () => {
    // What a run killed between its last call and its last reading leaves behind.
    const fixture = await startFixture(residencyFixture({ tables: [[resident('m', GIB, GIB, 'x')]] }));
    const dir = tempDir('briefboard-eval-residency-unsealed-');
    const out = path.join(dir, 'answers.jsonl');
    assert.strictEqual((await callWith(fixture, { out })).status, 0);
    const line = score.readAnswers(out)[0];

    const unsealed = JSON.parse(JSON.stringify(line));
    delete unsealed.provenance.residency.after;
    const partial = provenance.gradeArtifact([unsealed]).environment;
    assert.strictEqual(partial.grade, 'partial');
    assert.match(partial.why, /the closing reading was never taken/);
    assert.strictEqual(provenance.gradeArtifact([unsealed]).grade, 'provenanced', 'an unsealed run was demoted');

    const none = JSON.parse(JSON.stringify(line));
    delete none.provenance.residency;
    assert.strictEqual(provenance.gradeArtifact([none]).environment.grade, 'absent');
    assert.strictEqual(provenance.gradeArtifact([none]).grade, 'provenanced', 'the observation was made required');
  });

  it('a resumed run seals only the cases it called: the other lines keep the environment they ran in', async () => {
    const first = await startFixture(
      residencyFixture({ version: '1.1.1', tables: [[resident('qwen3-coder:30b', 18 * GIB, 18 * GIB, 'a')]] })
    );
    const dir = tempDir('briefboard-eval-residency-resume-');
    const out = path.join(dir, 'answers.jsonl');
    assert.strictEqual((await callWith(first, { out, only: ['T-0322/intact'] })).status, 0);

    // A second sitting: another server build, another neighbour. The line already
    // in the file was not produced under it, and must not come to claim it was.
    const second = await startFixture(
      residencyFixture({ version: '2.2.2', tables: [[resident('qwen3-embedding:0.6b', GIB, 5 * GIB, 'b')]] })
    );
    const res = await callWith(second, { out, only: ['T-0322/intact', 'T-0322/gap'] });
    assert.strictEqual(res.status, 0, res.stderr);

    const lines = score.readAnswers(out);
    assert.strictEqual(lines.length, 2);
    const byCase = new Map(lines.map((l) => [l.case, residencyOf(l)]));
    assert.strictEqual(
      byCase.get('T-0322/intact').after.serverVersion,
      '1.1.1',
      'the resumed process rewrote a line it did not call'
    );
    assert.strictEqual(byCase.get('T-0322/gap').before.serverVersion, '2.2.2');
    assert.strictEqual(byCase.get('T-0322/gap').after.serverVersion, '2.2.2');
    // resumedFrom already says the declared history is not the one performed; this
    // says the same of the environment, which is the larger term (T-0366).
    assert.strictEqual(lines[1].provenance.resumedFrom, 1);
    assert.strictEqual(
      provenance.gradeArtifact(lines).environment.readings.length,
      2,
      'two sittings were collapsed into one'
    );
  });

  it('a run with nothing left to call reads nothing: there is no first call to sit before', async () => {
    const fixture = await startFixture(residencyFixture({ tables: [[]] }));
    const dir = tempDir('briefboard-eval-residency-noop-');
    const out = path.join(dir, 'answers.jsonl');
    assert.strictEqual((await callWith(fixture, { out })).status, 0);
    const readings = () => fixture.requests.filter((r) => r.url === '/api/ps').length;
    assert.strictEqual(readings(), 2, 'a run that called the model did not read before and after');
    assert.strictEqual((await callWith(fixture, { out })).status, 0);
    assert.strictEqual(readings(), 2, 'a run that made no call still observed an interval it did not use');
    assert.strictEqual(score.readAnswers(out).length, 1);
  });
});

describe('the observation is optional, so the record written before it is unchanged (T-0379)', () => {
  it('the artifacts written before the field read ABSENT, and none of them is demoted for it', () => {
    // Every file here read ABSENT when the field shipped, because none had been
    // written since. The four T-0382 arms were, and they are the first artifacts in
    // this directory whose environment is a record rather than a fingerprint — so
    // the assertion becomes the distinction it was standing in for, exactly as the
    // demoted/provenanced one did when the first provenanced file arrived.
    const files = fs.readdirSync(ANSWERS_DIR).filter((f) => f.endsWith('.jsonl'));
    assert.ok(files.length >= 31, `only ${files.length} artifacts — the record shrank`);
    const manifest = provenance.loadManifest();
    const observed = [];
    for (const f of files) {
      const graded = provenance.gradeArtifact(score.readAnswers(path.join(ANSWERS_DIR, f)));
      if (graded.environment.grade === 'recorded') observed.push(f);
      else assert.strictEqual(graded.environment.grade, 'absent', `${f} claims half an observation`);
      // The decision, asserted: the field is NOT in REQUIRED_FIELDS, so the grade
      // each of these files carried before this card is the grade it carries now.
      assert.strictEqual(graded.grade, manifest.files[f].grade, `${f} changed grade when the field was added`);
    }
    assert.deepStrictEqual(
      observed.sort(),
      [
        'T-0382-quote-armA-free-30b.jsonl',
        'T-0382-quote-armB-neighbour-30b.jsonl',
        'T-0382-quote-armB2-busy-neighbour-30b.jsonl',
        'T-0382-quote-armC-reload-each-call-30b.jsonl',
      ],
      'the set of artifacts that observed their environment changed without the manifest saying so'
    );
    assert.ok(
      !provenance.REQUIRED_FIELDS.some(([n]) => n === 'residency'),
      'requiring the observation would demote every older file at once, the ones it exists to serve included'
    );
  });

  it('the three states are the three the code can produce, so a fourth cannot arrive unnamed', () => {
    const line = (residency) => ({
      case: 'T-0001/intact',
      contract: 'quote',
      raw: '{}',
      provenance: { ...(residency === undefined ? {} : { residency }) },
    });
    const reading = { ok: true, at: 'x', url: 'u', serverVersion: '1', models: [] };
    const produced = [
      provenance.environmentOf([line(undefined)]).grade,
      provenance.environmentOf([line({ api: 'a', before: reading })]).grade,
      provenance.environmentOf([line({ api: 'a', before: reading, after: reading })]).grade,
    ];
    assert.deepStrictEqual(produced, ['absent', 'partial', 'recorded']);
    assert.deepStrictEqual([...produced].sort(), [...provenance.ENVIRONMENT_GRADES].sort());
  });

  it('--churn still reads them, and the throughput fingerprint is not retired by the field', () => {
    const scored = (name) => {
      const file = ANSWERS(name);
      return score.scoreRun({ set: score.loadSet(), answers: score.readAnswers(file), key: 'current', file });
    };
    const page = score.renderChurn(
      score.churn([scored('T-0366-quote-solo-forward-30b'), scored('T-0366-quote-h3-forward-30b')])
    );
    assert.match(page, /THROUGHPUT: 123, 23 tok\/s/, 'the fingerprint stopped working where the field is absent');
    assert.match(page, /FURTHER APART THAN ANY TWO RUNS SERVED THE SAME WAY HERE/);
    assert.match(page, /ENVIRONMENT: absent, absent/);
    assert.match(page, /it cannot say how/);
  });

  it('and where the field IS present it says what the fingerprint could only hint at (T-0382)', () => {
    // The point of the field, on the first pair of files that carry it. Arm A's
    // closing reading names the 30B wholly in VRAM; arm B2's names nothing at all,
    // because by the time the run ended the model it had just been answering with
    // had already been evicted again. A rate cannot say that; two readings can.
    const armA = score.readAnswers(ANSWERS('T-0382-quote-armA-free-30b'));
    const armB2 = score.readAnswers(ANSWERS('T-0382-quote-armB2-busy-neighbour-30b'));
    const env = (lines) => provenance.environmentOf(lines);
    assert.strictEqual(env(armA).grade, 'recorded');
    assert.strictEqual(env(armB2).grade, 'recorded');

    const reading = (lines, end) => lines[0].provenance.residency[end];
    assert.deepStrictEqual(reading(armA, 'before').models, [], 'arm A did not start on an empty card');
    const [held] = reading(armA, 'after').models;
    assert.strictEqual(held.name, 'qwen3-coder:30b');
    // NOT a partial offload: the server states that all of it is on the card. The
    // slow arm is not a model that spilled to the CPU, which is what this card was
    // filed believing.
    assert.strictEqual(held.size_vram, held.size);

    const [neighbour] = reading(armB2, 'before').models;
    assert.strictEqual(neighbour.name, 'qwen3-embedding:0.6b');
    assert.deepStrictEqual(reading(armB2, 'after').models, [], 'arm B2 ended with something still resident');
    assert.ok(
      provenance.residencyMoved(reading(armB2, 'before'), reading(armB2, 'after')).some((l) => /LEFT/.test(l)),
      'the neighbour leaving under the run was not reported as movement'
    );
  });
});

// ---------- T-0398: the keep-alive, which is the visible edge of the lever ----------

describe('a model CALLED under the run is reported, and it is reported as what follows (T-0398)', () => {
  const OPENED = '2026-08-26T09:00:00Z';
  const CLOSED = '2026-08-26T09:20:00Z'; // twenty minutes, so a bound in seconds is legible
  const reading = (models, when) => ({ ok: true, at: when, url: 'u', serverVersion: '1', models });
  const NEIGHBOUR = 'qwen3-embedding:0.6b';
  const OURS = 'qwen3-coder:30b';
  /** The same model in both readings, with only its expiry differing. */
  const across = (name, wasExpiry, nowExpiry) => [
    reading([resident(name, GIB, GIB, wasExpiry)], OPENED),
    reading([resident(name, GIB, GIB, nowExpiry)], CLOSED),
  ];

  it('an expiry advancing across the whole window is reported, and the words name the consequence', () => {
    // The hand measurement this card was filed on, at twenty minutes instead of
    // twenty seconds: nothing arrived, nothing left, nothing changed size, and the
    // keep-alive was being rewritten throughout. Before this card that pair
    // reported [] — a run served under the slow condition and no line saying so.
    const [was, now] = across(NEIGHBOUR, '2026-08-26T09:05:00Z', '2026-08-26T09:25:00Z');
    const [flag, ...rest] = provenance.residencyMoved(was, now, OURS);
    assert.deepStrictEqual(rest, [], 'one moved model produced more than one line');
    assert.match(flag, /^qwen3-embedding:0\.6b was CALLED DURING THIS RUN by something outside it/);
    assert.match(flag, /keep-alive advanced 1200\.0s over the 1200\.0s between the readings/);
    // The sentence that is the point of the card. "A neighbour was busy" is a fact
    // about a stranger; this is what the reader comparing two artifacts needs.
    assert.match(flag, /THIS RUN MAY HAVE BEEN SERVED UNDER REPEATED MODEL LOADS/);
    assert.match(flag, /T-0382/);
  });

  it('an expiry that moved LESS than the window bounds when the calling stopped, and says so', () => {
    // The distinction the card asks for, and the only form of it two samples can
    // support. `elapsed - delta` is a LOWER bound on the quiet tail, so a large
    // one proves the calling stopped — while a bound of zero proves nothing, which
    // is why the other branch declines to claim the calling continued.
    const [was, now] = across(NEIGHBOUR, '2026-08-26T09:05:00Z', '2026-08-26T09:10:00Z');
    const [quiet] = provenance.residencyMoved(was, now, OURS);
    assert.match(quiet, /keep-alive advanced 300\.0s over the 1200\.0s between the readings/);
    assert.match(quiet, /the last call was at least 900\.0s before the closing reading/);

    const [busy] = provenance.residencyMoved(...across(NEIGHBOUR, '2026-08-26T09:05:00Z', '2026-08-26T09:25:00Z'), OURS);
    assert.match(busy, /the advance covers the whole window/);
    assert.match(busy, /is not proof of it/, 'being called throughout was asserted rather than declined');
    assert.ok(
      !/at least/.test(busy),
      'a window the advance covers was given a quiet tail, which the readings do not bound'
    );
  });

  it('the run\'s OWN model is excluded, and the exclusion is not a blanket silence', () => {
    // The reason this was left out of T-0379: the run refreshes its own model on
    // every call, so reporting that is pure noise. The second half is what makes
    // the first half worth anything — the same pair with a name that is not the
    // run's is reported, so "excluded" is a decision about the name and not a
    // flag that never fires.
    const ours = across(OURS, '2026-08-26T09:05:00Z', '2026-08-26T09:25:00Z');
    assert.deepStrictEqual(provenance.residencyMoved(...ours, OURS), []);
    assert.strictEqual(provenance.residencyMoved(...ours, NEIGHBOUR).length, 1);

    // And it is per ENTRY, not per pair: the real shape is both models refreshed
    // at once, and exactly one of them is news.
    const both = (expiries) =>
      reading(
        [resident(OURS, GIB, GIB, expiries[0]), resident(NEIGHBOUR, GIB, GIB, expiries[1])],
        expiries[2]
      );
    const moved = provenance.residencyMoved(
      both(['2026-08-26T09:05:00Z', '2026-08-26T09:05:00Z', OPENED]),
      both(['2026-08-26T09:25:00Z', '2026-08-26T09:25:00Z', CLOSED]),
      OURS
    );
    assert.strictEqual(moved.length, 1, 'the run refreshing its own model was reported beside the neighbour');
    assert.match(moved[0], /^qwen3-embedding:0\.6b/);
  });

  it('the exclusion survives the two spellings a server uses for one model', () => {
    // `/api/ps` answers with what it LOADED, which is the requested name with
    // `:latest` appended when the request left the tag off. An exact string
    // compare reports the run's own model as a stranger, on every run against a
    // model asked for without a tag.
    const [was, now] = across('llama3:latest', '2026-08-26T09:05:00Z', '2026-08-26T09:25:00Z');
    assert.deepStrictEqual(provenance.residencyMoved(was, now, 'llama3'), []);
    assert.deepStrictEqual(provenance.residencyMoved(was, now, 'LLAMA3'), []);
    assert.strictEqual(provenance.residencyMoved(was, now, 'llama2').length, 1, 'a different model was excluded');
  });

  it('an expiry that did not move raises nothing, however long the run was', () => {
    // Time passing is not a call. Ollama rewrites `expires_at` when a request
    // touches the model and at no other moment, so an unchanged expiry over twenty
    // minutes is a model nobody asked for — which is arm B1, and arm B1 changed
    // nothing.
    const [was, now] = across(NEIGHBOUR, '2026-08-26T09:05:00Z', '2026-08-26T09:05:00Z');
    assert.deepStrictEqual(provenance.residencyMoved(was, now, OURS), []);
  });

  it('a model that only arrived, or only left, is not a keep-alive case', () => {
    const held = [resident(NEIGHBOUR, GIB, GIB, '2026-08-26T09:05:00Z')];
    const later = [resident(NEIGHBOUR, GIB, GIB, '2026-08-26T09:25:00Z')];
    assert.deepStrictEqual(provenance.residencyMoved(reading([], OPENED), reading(later, CLOSED), OURS), [
      `${NEIGHBOUR} ARRIVED, holding ${GIB} bytes in VRAM`,
    ]);
    assert.deepStrictEqual(provenance.residencyMoved(reading(held, OPENED), reading([], CLOSED), OURS), [
      `${NEIGHBOUR} LEFT`,
    ]);
  });

  it('an expiry moving BACKWARD is a call too, and is not read as an advance', () => {
    // Something set a SHORTER keep-alive on it, which only a request can do. The
    // mistake this guards is `delta > 0` as the test for a call, which reads this
    // pair as a quiet model.
    const [was, now] = across(NEIGHBOUR, '2026-08-26T09:05:00Z', '2026-08-26T09:02:00Z');
    const [flag] = provenance.residencyMoved(was, now, OURS);
    assert.match(flag, /CALLED DURING THIS RUN/);
    assert.match(flag, /moved BACKWARD 180\.0s/);
    assert.ok(!/advanced/.test(flag), 'a shortened keep-alive was reported as an advance');
  });

  it('a caller that names no model of its own blames nobody', () => {
    // Nothing can be excluded, so nothing is claimed about who called. Reporting
    // it as a stranger would be a false alarm on every run; dropping it would be a
    // silent miss.
    const [was, now] = across(OURS, '2026-08-26T09:05:00Z', '2026-08-26T09:25:00Z');
    const [flag] = provenance.residencyMoved(was, now);
    assert.match(flag, /CALLED DURING THIS RUN/);
    assert.match(flag, /the caller named no model of its own, so nothing was excluded/);
    assert.ok(!/by something outside it/.test(flag), 'an unattributable call was blamed on a stranger');
  });

  it('run.js hands its own model to the comparison, and the page explains the flag', async () => {
    const advancing = (name) => [
      [resident(name, GIB, GIB, '2026-08-26T09:05:00Z')],
      [resident(name, GIB, GIB, '2026-08-26T09:25:00Z')],
    ];
    const fixture = await startFixture(residencyFixture({ tables: advancing(NEIGHBOUR) }));
    const dir = tempDir('briefboard-eval-keepalive-');
    const out = path.join(dir, 'answers.jsonl');
    const res = await callWith(fixture, { out });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /residency MOVED under this run: qwen3-embedding:0\.6b was CALLED DURING THIS RUN/);

    const lines = score.readAnswers(out);
    const env = provenance.gradeArtifact(lines).environment;
    assert.strictEqual(env.moved.length, 1);
    const page = score.renderReport(score.scoreRun({ set: score.loadSet(), answers: lines, key: 'current' }));
    assert.match(page, /THE ENVIRONMENT MOVED UNDER THIS RUN/);
    assert.match(page, /WHY A MODEL BEING CALLED IS THE FLAG AND NOT A CURIOSITY/);
    assert.match(page, /What it does NOT say: how OFTEN/, 'the page implied a rate two samples cannot carry');

    // The other half, through the real entry point: the run's own model refreshed
    // exactly the same way says nothing. Without the model name at run.js's call
    // site this is a stranger on every run that ever succeeded.
    const own = await startFixture(residencyFixture({ tables: advancing('fixture-model') }));
    const outOwn = path.join(tempDir('briefboard-eval-keepalive-own-'), 'answers.jsonl');
    const resOwn = await callWith(own, { out: outOwn });
    assert.strictEqual(resOwn.status, 0, resOwn.stderr);
    assert.ok(!/CALLED DURING THIS RUN/.test(resOwn.stdout), 'the run reported itself as a foreign caller');
    assert.deepStrictEqual(provenance.gradeArtifact(score.readAnswers(outOwn)).environment.moved, []);
  });

  it('no committed artifact gains the flag, and the reason is a property of the record', () => {
    // The re-score AC. Nothing in doc/eval/answers/ is reclassified by this card,
    // and the second assertion is why rather than a hope: in every pair the record
    // holds, the model set CHANGES between the two readings — arm A starts on an
    // empty card, arm B2 ends on one — so no model is in both readings anywhere
    // and there is no expiry to compare. If a future artifact does carry a pair
    // that holds a model still, this case fails and the flag has to be read, not
    // assumed absent.
    let pairs = 0;
    for (const file of fs.readdirSync(ANSWERS_DIR).filter((n) => n.endsWith('.jsonl'))) {
      const lines = score.readAnswers(path.join(ANSWERS_DIR, file));
      const env = provenance.environmentOf(lines);
      for (const m of env.moved) {
        assert.ok(!m.includes(provenance.CALLED_DURING_RUN), `${file} was reclassified by T-0398: ${m}`);
      }
      for (const { before, after } of env.readings) {
        if (!before || !after || before.ok !== true || after.ok !== true) continue;
        pairs += 1;
        const opening = new Set((before.models || []).map((m) => m.model || m.name));
        const shared = (after.models || []).filter((m) => opening.has(m.model || m.name));
        assert.deepStrictEqual(shared, [], `${file} holds a model across both readings; read its expiry`);
      }
    }
    assert.ok(pairs >= 18, `only ${pairs} complete pairs were examined, so the sweep proves little`);
  });
});

describe('what moved the answers between the two mornings: the load, not the card (T-0382)', () => {
  // The controlled experiment, kept where it can go stale loudly. T-0366 measured
  // the same command disagreeing with itself on 9 of 15 cases across two days with
  // every recorded input identical, and could attribute it to nothing. T-0382 ran
  // four arms on one machine inside twenty minutes and reproduced BOTH mornings on
  // purpose. These assertions are that reproduction; if the artifacts are ever
  // re-cut, the card's conclusion has to be re-earned rather than re-read.
  const raws = (name) => {
    const m = new Map();
    for (const line of score.readAnswers(ANSWERS(name))) m.set(line.case, line.raw);
    return m;
  };
  /** The cases two files answer differently, on the RAW model text. */
  const differing = (a, b) => {
    const [x, y] = [raws(a), raws(b)];
    return [...x.keys()].filter((c) => y.has(c) && x.get(c) !== y.get(c)).sort();
  };
  const SAME = [];

  it('arm A — an empty card, one model load — reproduces 2026-08-25 to the byte', () => {
    assert.deepStrictEqual(differing('T-0382-quote-armA-free-30b', 'T-0366-quote-solo-forward-30b'), SAME);
    assert.strictEqual(raws('T-0382-quote-armA-free-30b').size, 15);
  });

  it('arm B1 — the neighbour resident but IDLE — changes nothing, because the server evicts it', () => {
    // The arm as the brief designed it, and the reason it is not the answer: a
    // model merely loaded beside the 30B is not an occupied card. Ollama made room
    // by unloading it, so arm B1 is arm A with extra steps.
    assert.deepStrictEqual(differing('T-0382-quote-armB-neighbour-30b', 'T-0382-quote-armA-free-30b'), SAME);
  });

  it('arm C — an empty card, one load PER CALL — reproduces 2026-08-26 to the byte, in every order', () => {
    // Every committed `quote` run of that morning, whatever order it asked the
    // cases in and whether or not it was preceded by a reload. They are all one
    // answer set, because a model with no request history behind it is a pure
    // function of the case.
    for (const morning of [
      'T-0366-quote-h3-forward-30b',
      'T-0366-quote-h3-reverse-30b',
      'T-0366-quote-h3-rotate-5-30b',
      'T-0366-quote-walk-run1-30b',
      'T-0366-quote-walk-run2-30b',
    ])
      assert.deepStrictEqual(differing('T-0382-quote-armC-reload-each-call-30b', morning), SAME, morning);
  });

  it('arm B2 — a BUSY neighbour — is arm C, because the eviction it causes is per call', () => {
    assert.deepStrictEqual(
      differing('T-0382-quote-armB2-busy-neighbour-30b', 'T-0382-quote-armC-reload-each-call-30b'),
      SAME
    );
  });

  it('and the two conditions differ on the same 9 of 15 the two mornings differed on', () => {
    // The quantity the card was filed for. It is now produced deliberately, on one
    // machine, minutes apart — and it is the same nine cases.
    const nine = [
      'T-0320/gap',
      'T-0320/intact',
      'T-0322/gap',
      'T-0322/intact',
      'T-0326/gap',
      'T-0326/intact',
      'T-0328/gap',
      'T-0330/gap',
      'T-0330/intact',
    ];
    assert.deepStrictEqual(differing('T-0382-quote-armA-free-30b', 'T-0382-quote-armC-reload-each-call-30b'), nine);
    assert.deepStrictEqual(differing('T-0366-quote-solo-forward-30b', 'T-0366-quote-h3-forward-30b'), nine);
  });

  it('the divergence starts at the fourth case, which is where a request history first exists', () => {
    // Not decoration. Under one load, case n is answered by a server that has
    // served n-1 requests; under a load per call it has served none. The first
    // three agree and the split opens after them, which is what a history that
    // ACCUMULATES looks like and is not what a different device would look like.
    const seqOf = new Map(
      score.readAnswers(ANSWERS('T-0382-quote-armA-free-30b')).map((l) => [l.case, l.provenance.seq])
    );
    const moved = differing('T-0382-quote-armA-free-30b', 'T-0382-quote-armC-reload-each-call-30b').map((c) =>
      seqOf.get(c)
    );
    assert.strictEqual(Math.min(...moved), 4);
    assert.ok(seqOf.size === 15 && Math.max(...moved) <= 15);
  });

  it('the slow arm ran wholly on the GPU, so the 22 tok/s of 2026-08-26 was never a CPU', () => {
    // The inference this card was filed on — "on 08-25 the model ran on the GPU and
    // on 08-26 it did not" — refuted from the server's own words. Arm C is the slow
    // population and every one of its fifteen closing readings puts the whole model
    // in VRAM. What the rate was measuring is an 18 GB load inside each call.
    const lines = score.readAnswers(ANSWERS('T-0382-quote-armC-reload-each-call-30b'));
    assert.strictEqual(lines.length, 15);
    for (const line of lines) {
      const { before, after } = line.provenance.residency;
      assert.deepStrictEqual(before.models, [], `${line.case} did not begin with an unloaded model`);
      const [held] = after.models;
      assert.strictEqual(held.name, 'qwen3-coder:30b');
      assert.strictEqual(held.size_vram, held.size, `${line.case} was split across devices after all`);
    }
    // Fifteen readings of "nothing resident, then all of it resident" is fifteen
    // loads, stated by the server. It is the one thing in this directory that says
    // the condition rather than fingerprinting it.
    assert.strictEqual(new Set(lines.map((l) => l.provenance.runId)).size, 15);
  });
});
