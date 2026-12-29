'use strict';

// T-0384: acceptance used to be a status and four prose sections. Nothing could
// say WHICH criterion was satisfied, which was not, which had insufficient
// evidence, and what any of those rested on — so this file is about the shelf
// that can, and about the three things it deliberately refuses to become.
//
// The assertions that matter most are not the happy path:
//   - an epistemic class cannot be promoted, because there is no slot to promote
//     it in (four tests, one of them a hand-planted `"class"` key);
//   - a record survives a version that does not know its fields, byte for byte;
//   - a criterion edited after a row was written reads as STALE and its verdict
//     is not reported at all;
//   - nothing model-driven can write a row, asserted by scanning for the path
//     rather than by trusting the comment that says there is none — with a
//     positive control, because a scanner that finds nothing anywhere is not a
//     guard.
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseBacklog,
  serializeBacklog,
  parsePreamble,
  EVIDENCE_CLASSES,
  EVIDENCE_TYPES,
  UNKNOWN_EVIDENCE_CLASS,
  evidenceClass,
  criterionHash,
  CRITERION_HASH_LEN,
  buildReviewRow,
  appendReviewRow,
  parseReviewRecords,
  lastReviewRecordNumber,
  reviewCoverage,
  REVIEW_VERDICTS,
} = require('../server/parser.js');
const { stripProse } = require('./helpers/js-source.js');
const { tempDir } = require('./helpers/tmp.js');
// Requiring this registers the pacing hook every file of blocking spawnSync
// tests needs (CONTRIBUTING.md, T-0311).
const { runCli, makeTmpRoot, backlogPath, briefDir, readTasks, add, addBrief } = require('./helpers/task-cli.js');

const ROOT = path.join(__dirname, '..');
const CRITERIA = ['the first thing works', 'the second thing wraps', 'the third thing'];

function writeCriteria(root, briefId, criteria) {
  const file = path.join(briefDir(root), `${briefId}-the-slug.md`);
  fs.writeFileSync(
    file,
    `# ${briefId} · The slug\n\n## Acceptance criteria\n${criteria.map((c) => `- [ ] ${c}\n`).join('')}`
  );
  return file;
}

/** A live card with one brief carrying `criteria`, in a throwaway root. */
function cardWithBrief(criteria = CRITERIA) {
  const root = makeTmpRoot();
  const id = add(root, ['--type', 'feature', '--priority', 'Major', '--title', 'A card to review']);
  addBrief(root, id, 'the-slug');
  const brief = `${id}-01`;
  return { root, id, brief, briefFile: writeCriteria(root, brief, criteria) };
}

const write = (root, id, args) => runCli(root, ['review-record', id, ...args]);
const read = (root, id, args = []) => runCli(root, ['review-record', id, ...args]);
const readJson = (root, id, args = []) => {
  const res = read(root, id, ['--json', ...args]);
  assert.strictEqual(res.status, 0, `review-record --json failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
};
const descriptionOf = (root, id) => readTasks(root).find((t) => t.id === id).description;

describe('a row can say each of the three things, with reasoning and typed evidence (T-0384)', () => {
  it('writes satisfied / not-satisfied / insufficient-evidence, and reads each back', () => {
    const { root, id, brief } = cardWithBrief();
    for (const [i, verdict] of REVIEW_VERDICTS.entries()) {
      const res = write(root, id, [
        '--criterion',
        String(i + 1),
        '--verdict',
        verdict,
        '--reasoning',
        `why ${verdict}`,
        '--evidence',
        'session:s-42',
      ]);
      assert.strictEqual(res.status, 0, `writing ${verdict} failed: ${res.stderr}`);
    }
    const doc = readJson(root, id);
    assert.deepStrictEqual(
      doc.briefs[0].items.map((c) => c.verdict),
      REVIEW_VERDICTS
    );
    assert.strictEqual(doc.briefs[0].brief, brief);
    assert.strictEqual(doc.records, 1);
    assert.strictEqual(doc.rows, 3);
  });

  it('insufficient-evidence is a verdict of its own, not an absence of one', () => {
    const { root, id } = cardWithBrief();
    write(root, id, ['--criterion', '1', '--verdict', 'insufficient-evidence', '--reasoning', 'nothing shows it']);
    const [item] = readJson(root, id).briefs[0].items;
    assert.strictEqual(item.state, 'reviewed');
    assert.strictEqual(item.verdict, 'insufficient-evidence');
    // The distinction the card exists for: this is not the same as criterion 3,
    // which nobody looked at.
    assert.strictEqual(readJson(root, id).briefs[0].items[2].state, 'uncovered');
  });

  it('keeps the reasoning verbatim, and a verdict outside the three is refused', () => {
    const { root, id } = cardWithBrief();
    const reasoning = 'The run exited 0; see s-42. It is 12 > 3 & "quoted".';
    write(root, id, ['--criterion', '1', '--verdict', 'satisfied', '--reasoning', reasoning]);
    const [row] = parseReviewRecords(descriptionOf(root, id))[0].rows;
    assert.strictEqual(row.reasoning, reasoning);

    const res = write(root, id, ['--criterion', '2', '--verdict', 'probably', '--reasoning', 'x']);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /--verdict must be one of/);
  });

  it('refuses a verdict with no reasoning: that is the paragraph the record replaces', () => {
    const { root, id } = cardWithBrief();
    const res = write(root, id, ['--criterion', '1', '--verdict', 'satisfied']);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /--reasoning is required/);
    assert.strictEqual(parseReviewRecords(descriptionOf(root, id)).length, 0, 'a refused call wrote something');
  });

  it('refuses a criterion the brief does not have, naming how many it has', () => {
    const { root, id } = cardWithBrief();
    const res = write(root, id, ['--criterion', '9', '--verdict', 'satisfied', '--reasoning', 'x']);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /lists 3 acceptance criteria; there is no criterion 9/);
  });

  it('--new opens the next record, and rows without it join the last one', () => {
    const { root, id } = cardWithBrief();
    write(root, id, ['--criterion', '1', '--verdict', 'satisfied', '--reasoning', 'first round']);
    write(root, id, ['--criterion', '2', '--verdict', 'satisfied', '--reasoning', 'first round']);
    assert.strictEqual(lastReviewRecordNumber(descriptionOf(root, id)), 1);
    write(root, id, ['--criterion', '1', '--verdict', 'not-satisfied', '--reasoning', 'after rework', '--new']);
    const records = parseReviewRecords(descriptionOf(root, id));
    assert.deepStrictEqual(
      records.map((r) => [r.number, r.rows.length]),
      [
        [1, 2],
        [2, 1],
      ]
    );
    // The later round is the one that stands.
    const [first] = readJson(root, id).briefs[0].items;
    assert.strictEqual(first.verdict, 'not-satisfied');
    assert.strictEqual(first.record, 2);
  });
});

describe('the epistemic class comes with the type and cannot be promoted (T-0384)', () => {
  it('every type has a class fixed in the code, and an unknown type is not observed', () => {
    assert.deepStrictEqual(Object.keys(EVIDENCE_CLASSES).sort(), [...EVIDENCE_TYPES].sort());
    assert.deepStrictEqual(EVIDENCE_CLASSES, {
      report: 'REPORTED',
      session: 'OBSERVED',
      git: 'OBSERVED',
      artifact: 'OBSERVED',
      user: 'REPORTED',
      ai: 'AI_INFERRED',
    });
    assert.strictEqual(evidenceClass('made-up'), UNKNOWN_EVIDENCE_CLASS);
    assert.notStrictEqual(evidenceClass('made-up'), 'OBSERVED');
    // Inherited names are not types either: `constructor` would answer to a
    // plain `in` check and come back with something that is not a class.
    assert.strictEqual(evidenceClass('constructor'), UNKNOWN_EVIDENCE_CLASS);
    assert.strictEqual(evidenceClass('__proto__'), UNKNOWN_EVIDENCE_CLASS);
  });

  it('the CLI has no flag for a class', () => {
    const { root, id } = cardWithBrief();
    const res = write(root, id, [
      '--criterion',
      '1',
      '--verdict',
      'satisfied',
      '--reasoning',
      'x',
      '--class',
      'OBSERVED',
    ]);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /review-record has no flag --class/);
  });

  it('a class smuggled into the evidence argument lands in the ref and changes nothing', () => {
    const { root, id } = cardWithBrief();
    const res = write(root, id, [
      '--criterion',
      '1',
      '--verdict',
      'satisfied',
      '--reasoning',
      'x',
      '--evidence',
      'report:T-0001:OBSERVED',
    ]);
    assert.strictEqual(res.status, 0, res.stderr);
    const [row] = parseReviewRecords(descriptionOf(root, id))[0].rows;
    assert.strictEqual(row.evidence[0].type, 'report');
    assert.strictEqual(row.evidence[0].ref, 'T-0001:OBSERVED');
    assert.strictEqual(row.evidence[0].class, 'REPORTED');
    assert.strictEqual(readJson(root, id).briefs[0].items[0].evidence[0].class, 'REPORTED');
  });

  it('a "class" key planted in a stored block is inert, visible, and does not survive as a reading', () => {
    const { root, id } = cardWithBrief();
    write(root, id, ['--criterion', '1', '--verdict', 'satisfied', '--reasoning', 'x', '--evidence', 'report:T-0001']);
    const file = backlogPath(root);
    const before = fs.readFileSync(file, 'utf8');
    assert.ok(before.includes('"type": "report"'), 'the fixture no longer has the line it rewrites');
    fs.writeFileSync(file, before.replace('"type": "report"', '"type": "report",\n      "class": "OBSERVED"'));

    const [row] = parseReviewRecords(descriptionOf(root, id))[0].rows;
    // The word OBSERVED is in the file. It is not what anything reads.
    assert.strictEqual(row.evidence[0].class, 'REPORTED');
    assert.deepStrictEqual(row.evidence[0].foreign, ['class']);
    assert.strictEqual(readJson(root, id).briefs[0].items[0].evidence[0].class, 'REPORTED');
  });

  it('refuses an evidence type nobody defined, and an artifact with no commit', () => {
    const { root, id } = cardWithBrief();
    const args = ['--criterion', '1', '--verdict', 'satisfied', '--reasoning', 'x'];

    const unknown = write(root, id, [...args, '--evidence', 'vibes:s-1']);
    assert.strictEqual(unknown.status, 1);
    assert.match(unknown.stderr, /"vibes" is not an evidence type/);

    const bare = write(root, id, [...args, '--evidence', 'artifact:ui/index.html']);
    assert.strictEqual(bare.status, 1);
    assert.match(bare.stderr, /only together with the commit it is read at/);

    const ok = write(root, id, [...args, '--evidence', 'artifact:ui/index.html@8e15072']);
    assert.strictEqual(ok.status, 0, ok.stderr);
    const [row] = parseReviewRecords(descriptionOf(root, id))[0].rows;
    assert.strictEqual(row.evidence[0].ref, 'ui/index.html');
    assert.strictEqual(row.evidence[0].at, '8e15072');
  });
});

describe('a record survives a version that does not know it (T-0384, T-0095)', () => {
  it('a card carrying a record round-trips byte for byte', () => {
    const { root, id } = cardWithBrief();
    write(root, id, [
      '--criterion',
      '1',
      '--verdict',
      'satisfied',
      '--reasoning',
      'The session exited 0.\nSecond line, and a ## heading-looking one.',
      '--evidence',
      'session:s-42',
      '--evidence',
      'artifact:server/parser.js@8e15072',
    ]);
    write(root, id, ['--criterion', '2', '--verdict', 'insufficient-evidence', '--reasoning', 'nothing shows it']);

    const text = fs.readFileSync(backlogPath(root), 'utf8');
    assert.strictEqual(serializeBacklog(parseBacklog(text), parsePreamble(text)), text);
    // And the description really is what a phantom-task bug would have split:
    // the row is stored on one line inside a JSON string, so the "## " never
    // reaches the start of a line.
    assert.strictEqual(parseBacklog(text).length, 1);
    assert.match(descriptionOf(root, id), /Second line, and a ## heading-looking one\./);
  });

  it('a field this version does not know is still there after a read-write cycle', () => {
    const { root, id } = cardWithBrief();
    write(root, id, ['--criterion', '1', '--verdict', 'satisfied', '--reasoning', 'x']);
    const file = backlogPath(root);
    const planted = fs
      .readFileSync(file, 'utf8')
      .replace('"verdict": "satisfied"', '"verdict": "satisfied",\n  "confidence": "high"');
    fs.writeFileSync(file, planted);

    // Read and reported as foreign rather than silently dropped...
    const [row] = parseReviewRecords(descriptionOf(root, id))[0].rows;
    assert.deepStrictEqual(row.foreign, ['confidence']);
    assert.strictEqual(row.verdict, 'satisfied');

    // ...and untouched by a WRITE that goes through the same description.
    const res = write(root, id, ['--criterion', '2', '--verdict', 'not-satisfied', '--reasoning', 'y']);
    assert.strictEqual(res.status, 0, res.stderr);
    const after = fs.readFileSync(file, 'utf8');
    assert.ok(after.includes('"confidence": "high"'), 'a write dropped a field it does not know');
    assert.strictEqual(serializeBacklog(parseBacklog(after), parsePreamble(after)), after);
  });

  it('a block this version cannot parse is counted, never skipped', () => {
    const { root, id } = cardWithBrief();
    write(root, id, ['--criterion', '1', '--verdict', 'satisfied', '--reasoning', 'x']);
    const file = backlogPath(root);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"verdict": "satisfied",', '"verdict" satisfied'));
    const doc = readJson(root, id);
    assert.strictEqual(doc.unreadable, 1);
    assert.strictEqual(doc.rows, 0);
    assert.match(read(root, id).stdout, /cannot read/);
  });

  it('a decorated record heading is read, and is added to rather than duplicated', () => {
    const { root, id } = cardWithBrief();
    write(root, id, ['--criterion', '1', '--verdict', 'satisfied', '--reasoning', 'x']);
    const file = backlogPath(root);
    fs.writeFileSync(
      file,
      fs.readFileSync(file, 'utf8').replace('### Review record 1', '### Review record 1 — after rework')
    );
    assert.strictEqual(parseReviewRecords(descriptionOf(root, id))[0].rows.length, 1);

    write(root, id, ['--criterion', '2', '--verdict', 'satisfied', '--reasoning', 'y']);
    const records = parseReviewRecords(descriptionOf(root, id));
    assert.strictEqual(records.length, 1, 'the labelled heading was duplicated instead of added to');
    assert.strictEqual(records[0].rows.length, 2);
  });
});

describe('a criterion edited after a row was written reads as stale (T-0384)', () => {
  it('the verdict is not reported at all, and it is not reported about the new text either', () => {
    const { root, id, brief, briefFile } = cardWithBrief();
    write(root, id, ['--criterion', '1', '--verdict', 'satisfied', '--reasoning', 'it worked']);
    assert.strictEqual(readJson(root, id).briefs[0].items[0].verdict, 'satisfied');

    writeCriteria(root, brief, ['the first thing works DIFFERENTLY now', ...CRITERIA.slice(1)]);
    assert.ok(fs.existsSync(briefFile));

    const item = readJson(root, id).briefs[0].items[0];
    assert.strictEqual(item.state, 'stale');
    assert.strictEqual(item.verdict, null, 'a stale row was reported as a verdict about the new text');
    assert.strictEqual(item.rows, 1);
    assert.deepStrictEqual(readJson(root, id).briefs[0].stale, [1]);
    assert.match(read(root, id).stdout, /STALE/);
    // Stale is its own state: not "reviewed", and not "nobody looked at it".
    assert.deepStrictEqual(readJson(root, id).briefs[0].uncovered, [2, 3]);
    assert.strictEqual(readJson(root, id).briefs[0].covered, 0);
  });

  it('re-wrapping a criterion is not an edit; rewording it is', () => {
    const wrapped = 'the first thing\n      works over two lines';
    assert.strictEqual(criterionHash('the first thing works over two lines'), criterionHash(wrapped));
    assert.notStrictEqual(criterionHash('the first thing works'), criterionHash('the first thing worked'));
    assert.strictEqual(criterionHash('a').length, CRITERION_HASH_LEN);
    assert.match(criterionHash('a'), /^[0-9a-f]+$/);
  });

  it('a row against a criterion the brief no longer has is counted, not attached to a neighbour', () => {
    const { root, id, brief } = cardWithBrief();
    write(root, id, ['--criterion', '3', '--verdict', 'satisfied', '--reasoning', 'x']);
    writeCriteria(root, brief, CRITERIA.slice(0, 2));
    const doc = readJson(root, id);
    assert.strictEqual(doc.briefs[0].unattached, 1);
    assert.deepStrictEqual(doc.briefs[0].uncovered, [1, 2]);
  });
});

describe('the absence of a record is visible, and done is not gated on it (T-0384)', () => {
  it('no record, some criteria without a row, and every criterion covered are three different answers', () => {
    const { root, id } = cardWithBrief();

    const none = readJson(root, id);
    assert.strictEqual(none.records, 0);
    assert.strictEqual(none.briefs[0].covered, 0);
    assert.deepStrictEqual(none.briefs[0].uncovered, [1, 2, 3]);
    assert.match(read(root, id).stdout, /has NO review record/);

    write(root, id, ['--criterion', '1', '--verdict', 'satisfied', '--reasoning', 'x']);
    const partial = readJson(root, id);
    assert.strictEqual(partial.records, 1);
    assert.deepStrictEqual(partial.briefs[0].uncovered, [2, 3]);
    assert.doesNotMatch(read(root, id).stdout, /has NO review record/);

    for (const n of [2, 3]) write(root, id, ['--criterion', String(n), '--verdict', 'satisfied', '--reasoning', 'x']);
    const full = readJson(root, id);
    assert.deepStrictEqual(full.briefs[0].uncovered, []);
    assert.strictEqual(full.briefs[0].covered, 3);
  });

  it('a verdict resting on no evidence is recorded as such rather than refused', () => {
    const { root, id } = cardWithBrief();
    const res = write(root, id, ['--criterion', '1', '--verdict', 'satisfied', '--reasoning', 'I read the diff']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /NO EVIDENCE/);
    write(root, id, ['--criterion', '2', '--verdict', 'satisfied', '--reasoning', 'x', '--evidence', 'session:s-1']);

    const doc = readJson(root, id);
    assert.deepStrictEqual(doc.briefs[0].unevidenced, [1]);
    assert.match(read(root, id).stdout, /reviewed with NO evidence/);
  });

  it('the read exits 0 whatever it finds: the absence is reported, never enforced', () => {
    const { root, id } = cardWithBrief();
    assert.strictEqual(read(root, id).status, 0);
    // And `done` is reached with the record entirely empty.
    for (const to of ['open', 'ready', 'in_progress', 'review', 'done']) {
      const res = runCli(root, ['status', id, to]);
      assert.strictEqual(res.status, 0, `${to} was refused: ${res.stderr}`);
    }
    const closed = readJson(root, id);
    assert.strictEqual(closed.records, 0);
    assert.deepStrictEqual(closed.briefs[0].uncovered, [1, 2, 3]);
  });

  it('a brief whose criteria cannot be read is not reported as a clean card', () => {
    const { root, id, brief } = cardWithBrief();
    writeCriteria(root, brief, []);
    const doc = readJson(root, id);
    assert.ok(doc.briefs[0].unreadable, 'a brief with no criteria was reported as 0 of 0');
    assert.strictEqual(doc.briefs[0].covered, undefined);
  });
});

describe('nothing model-driven can write a row (T-0384)', () => {
  // The claim is about a PATH, so it is asserted by reading the sources for one.
  // A scan is only worth having if it can find what it looks for, hence the
  // positive control below: a scanner returning [] for every input is green and
  // says nothing (T-0182).
  const WRITERS = ['appendReviewRow', 'buildReviewRow'];
  const sourceFiles = () => {
    const files = [];
    for (const dir of ['server', 'tools', 'ui', 'bin']) {
      const at = path.join(ROOT, dir);
      if (!fs.existsSync(at)) continue;
      for (const name of fs.readdirSync(at)) {
        if (/\.(js|mjs|html)$/.test(name)) files.push(path.join(dir, name).replace(/\\/g, '/'));
      }
    }
    return files;
  };
  const mentions = (file, needle) =>
    stripProse(fs.readFileSync(path.join(ROOT, file), 'utf8'), { emptyStrings: true }).includes(needle);

  it('the scan finds a planted call, so its silence elsewhere means something', () => {
    const dir = tempDir('briefboard-review-record-scan-');
    const planted = path.join(dir, 'planted.js');
    fs.writeFileSync(planted, 'const t = {};\nt.description = appendReviewRow(t.description, 1, row);\n');
    assert.ok(
      stripProse(fs.readFileSync(planted, 'utf8'), { emptyStrings: true }).includes('appendReviewRow'),
      'the scanner cannot see a call it is pointed straight at'
    );
    // ...and it does not see one that is only talked about.
    const prose = path.join(dir, 'prose.js');
    fs.writeFileSync(prose, '// nothing here calls appendReviewRow\nconst message = "appendReviewRow";\n');
    assert.ok(!stripProse(fs.readFileSync(prose, 'utf8'), { emptyStrings: true }).includes('appendReviewRow'));
  });

  it('only tools/task.mjs writes a row, and the writer is defined in one place', () => {
    const callers = sourceFiles().filter((file) => WRITERS.some((w) => mentions(file, w)));
    assert.deepStrictEqual(
      callers.sort(),
      ['server/parser.js', 'tools/task.mjs'],
      'a review row is written somewhere other than the CLI subcommand'
    );
  });

  // This used to forbid the same four files every mention of the record, and one
  // of the four was the board. T-0419 changed that on purpose, so the two claims
  // that were folded together here are now apart — conflating them made this
  // assertion fail on a card that took nothing away:
  //
  //   - WRITING stays the CLI subcommand's alone, in every file, which is the
  //     assertion above and the WRITERS half of both assertions below;
  //   - READING is now something server/server.js does. The board draws what a
  //     card's record covers on the card in Review, and it has to derive that
  //     here: the criteria live in doc/brief/*.md, which the page cannot read,
  //     and a stale row is told from a current one by a sha256 the page has no
  //     synchronous way to compute. It reads through reviewCoverage() — the one
  //     definition of covered/stale/uncovered there is — which is the opposite
  //     of a second path to the record.
  //
  // The AI modules keep the whole prohibition, reading included: a model that
  // can read a verdict is one edit away from writing one, and neither of those
  // files has any reason to know the record exists.
  it('no AI module reaches the record at all', () => {
    for (const file of ['server/acceptance-review.js', 'server/model.js']) {
      const text = stripProse(fs.readFileSync(path.join(ROOT, file), 'utf8'), { emptyStrings: true });
      for (const needle of [...WRITERS, 'review-record', 'Review record', 'reviewCoverage']) {
        assert.ok(!text.includes(needle), `${file} names ${needle}: the record has a path it must not have`);
      }
    }
  });

  it('the board writes no row, and the page reads the record through neither', () => {
    // The board may read (below); it may not write, and it may not grow a route
    // that does.
    const board = stripProse(fs.readFileSync(path.join(ROOT, 'server', 'server.js'), 'utf8'), { emptyStrings: true });
    for (const needle of [...WRITERS, 'Review record']) {
      assert.ok(!board.includes(needle), `server/server.js names ${needle}: the board would be writing rows`);
    }
    // The page holds none of it: what it draws is the summary the server puts in
    // the payload, so there is nothing in the browser to turn into a write.
    const page = stripProse(fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8'), { emptyStrings: true });
    for (const needle of [...WRITERS, 'review-record', 'Review record', 'reviewCoverage', 'parseReviewRecords']) {
      assert.ok(!page.includes(needle), `ui/index.html names ${needle}: the record has a path it must not have`);
    }
  });

  it('what the board does read, it reads through the one reader (T-0419)', () => {
    // The other half, and it is a positive assertion on purpose: the danger in
    // narrowing the scan above is a board that goes on knowing the record and
    // starts telling stale from current in its own way. One reader, or the two
    // answers drift apart without either of them being wrong.
    const board = stripProse(fs.readFileSync(path.join(ROOT, 'server', 'server.js'), 'utf8'), { emptyStrings: true });
    assert.ok(board.includes('reviewCoverage'), 'the board decides coverage some other way now');
    assert.ok(board.includes('parseReviewRecords'), 'the board parses the record some other way now');
    assert.ok(!board.includes('criterionHash'), 'the board hashes a criterion itself instead of asking reviewCoverage');
  });

  // The write path DOES require server/acceptance-review.js — for
  // extractCriteria(), the one reader of a brief's criteria this project has, so
  // that the hash addresses what the AI operation reads. That is a pure function
  // over a file's text and not a route to a model, and this test is what keeps
  // the difference from being a matter of opinion.
  it('the command that writes a row reads a brief, and nothing else, from the AI module', () => {
    // Strings are KEPT here: a require path is a string, and emptying it would
    // make the "reaches model.js" half of this assertion vacuous.
    const text = stripProse(fs.readFileSync(path.join(ROOT, 'tools', 'task.mjs'), 'utf8'));
    const start = text.indexOf("case 'review-record'");
    const end = text.indexOf("case 'archive'", start);
    assert.ok(start !== -1 && end > start, 'the review-record case block moved; this scan reads nothing');
    const block = text.slice(start, end);

    assert.ok(block.includes('extractCriteria'), 'the criteria are read some other way now');
    for (const needle of ['model.js', 'reviewAcceptance', 'createModelClient', 'readModelSettings', 'MARKING']) {
      assert.ok(!block.includes(needle), `the review-record case reaches ${needle}`);
    }
    // One construction site and one write site, so a second writer cannot be
    // added inside the command that already has the right to write.
    assert.strictEqual((block.match(/buildReviewRow\(/g) || []).length, 1);
    assert.strictEqual((block.match(/appendReviewRow\(/g) || []).length, 1);
  });

  it('the file the record lives in does not require the model layer at all', () => {
    const parser = stripProse(fs.readFileSync(path.join(ROOT, 'server', 'parser.js'), 'utf8'));
    for (const module of ['model.js', 'acceptance-review.js']) {
      assert.ok(!parser.includes(module), `server/parser.js requires ${module}`);
    }
  });
});

describe('reviewCoverage() reads what it is given and invents nothing (T-0384)', () => {
  const rowFor = (criterion, verdict, hash, evidence = []) =>
    buildReviewRow({
      brief: 'T-0007-01',
      criterion,
      hash,
      verdict,
      reasoning: 'r',
      evidence,
      reviewed: '2026-08-26 10:00:00',
    });

  it('a row belonging to another brief never counts towards this one', () => {
    const foreign = { ...rowFor(1, 'satisfied', criterionHash('a')), brief: 'T-0009-01' };
    const description = appendReviewRow('', 1, foreign);
    const cover = reviewCoverage(parseReviewRecords(description), ['a'], 'T-0007-01');
    assert.strictEqual(cover.covered, 0);
    assert.deepStrictEqual(cover.uncovered, [1]);
  });

  it('a verdict this version does not recognise is not a verdict', () => {
    const rogue = { ...rowFor(1, 'satisfied', criterionHash('a')), verdict: 'approved' };
    const cover = reviewCoverage(parseReviewRecords(appendReviewRow('', 1, rogue)), ['a'], 'T-0007-01');
    assert.strictEqual(cover.items[0].state, 'reviewed');
    assert.strictEqual(cover.items[0].verdict, null);
  });

  it('a superseded row against older text is counted beside the one that stands', () => {
    let description = appendReviewRow('', 1, rowFor(1, 'not-satisfied', 'deadbeef'));
    description = appendReviewRow(description, 1, rowFor(1, 'satisfied', criterionHash('a'), [
      { type: 'git', ref: 'task/T-0007' },
    ]));
    const cover = reviewCoverage(parseReviewRecords(description), ['a'], 'T-0007-01');
    assert.strictEqual(cover.items[0].verdict, 'satisfied');
    assert.strictEqual(cover.items[0].stale, 1);
    assert.deepStrictEqual(cover.items[0].evidence, [{ type: 'git', class: 'OBSERVED' }]);
  });
});
