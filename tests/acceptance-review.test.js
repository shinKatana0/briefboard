'use strict';

// The acceptance-review operation (T-0350, slice B): a card's acceptance criteria
// read against its worker report, one row per criterion, every coverage claim
// carrying a quote that is checked against the report.
//
// **Nothing here touches a real model server**, for the reason slice A wrote
// down: CI has none and never will, so every case runs against an in-process
// http fixture on a kernel-assigned port, and no case excuses itself because a
// service is missing — a skip that depends on the machine is how a suite ends up
// green only on the machine that wrote it (T-0335). Both rules are asserted over
// the suite's own sources in tests/suite-hygiene.test.js rather than trusted to
// this comment.
//
// The measurement against a real Ollama that this slice also owes is on the
// card, not here, for exactly that reason.
//
// What the fixtures are built to do is LIE. A model that answers correctly proves
// almost nothing here: the whole point of this layer is what happens when the
// answer is wrong — a row missing, a row twice, a row for a criterion that does
// not exist, a quote that was never in the report. So the fixtures below return
// those, and the assertions are about the output being right anyway.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { runCli, runCliAsync, makeTmpRoot, backlogPath, briefDir, add, addBrief } = require('./helpers/task-cli.js');
const { removeOrReport } = require('./helpers/rm.js');
const { URL_ENV, MODEL_ENV, TIMEOUT_ENV, createModelClient } = require('../server/model.js');
const review = require('../server/acceptance-review.js');

const { MARKING, FINDINGS } = review;

// The field the operation's CURRENT contract asks the quote in, taken from that
// contract rather than typed here. The operation has had two spellings — `quote`
// and `report_quote` — and a fixture that spells the wrong one does not fail
// loudly: it reads as a model that answered nothing, and 124 of 130 rows once
// reclassified that way unnoticed (T-0357). Spelled through the contract, these
// fixtures follow the default wherever the measurement moves it, and
// tests/eval-harness.test.js pins which default that is.
const QUOTE = review.CONTRACTS[review.DEFAULT_CONTRACT].quoteField;

// ---------- the card the tests read ----------

// Seven criteria, and the number is load-bearing: every assertion about "a row
// per criterion" is against SEVEN, so a dropped row is a failure and not a
// shorter list nobody counted.
const CRITERIA = [
  'The command refuses when nothing is configured.',
  'A row appears for every criterion, even one the model forgot.',
  'A coverage claim carries a quote from the report.',
  'A quote that is not in the report is refused.',
  'The output is marked as inferred and unverified.',
  'Nothing is written to the backlog.',
  'An audit line records the call and not the answer.',
];

// The report the criteria are read against. Deliberately NOT a paraphrase of the
// criteria: the quotes the fixtures offer have to come from here or from nowhere.
const REPORT = [
  'Branch: `task/T-0001-fixture`.',
  '',
  '**What.** The refusal path was written first: with no variables set the command',
  'prints the name of the variable that would turn it on and exits without asking',
  'anything.',
  '',
  'The renderer builds its rows from the criteria list rather than from the answer,',
  'so a criterion nobody mentioned still occupies a line of the output.',
  '',
  'Every row that claims coverage carries the sentence it read that claim from, and',
  'the sentence is looked for in the report before it is shown.',
  '',
  'Verify: `node tools/test-run.mjs`.',
].join('\n');

// A sentence that IS in the report, for a fixture that tells the truth, and one
// that is not, for a fixture that does not. The second is the whole point of the
// quote check, so it must be plausible rather than obviously absurd.
const REAL_QUOTE = 'The renderer builds its rows from the criteria list rather than from the answer';
const FABRICATED_QUOTE = 'Every path was measured against a second implementation and agreed to the byte';

const servers = [];
const roots = [];

afterEach(async () => {
  while (servers.length) await servers.pop().close();
  while (roots.length) removeOrReport(roots.pop());
});

/**
 * An OpenAI-compatible endpoint on a port the kernel hands out. `answer` is a
 * function of the parsed request body, so a fixture can react to what was asked
 * — which is what keeps these assertions from being true of a fixture that
 * ignored the prompt entirely (T-0182).
 */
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
        /* a GET, or a test sending nonsense on purpose */
      }
      requests.push({ url: req.url, body: parsed });
      const reply = answer(parsed, requests.length);
      res.writeHead(reply.status || 200, { 'content-type': 'application/json' });
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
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
    port,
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

/** A completion whose content is `text`. The shape an OpenAI-compatible server promises. */
function completion(text, finishReason = 'stop') {
  return {
    body: {
      model: 'fixture-model',
      choices: [{ message: { role: 'assistant', content: text }, finish_reason: finishReason }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    },
  };
}

/** A completion carrying the rows a test dictates. */
function rowsCompletion(rows, finishReason) {
  return completion(JSON.stringify({ rows }), finishReason);
}

/**
 * A throwaway project with one card: seven criteria in its brief, one worker
 * report on the card. Returns the root and the ids.
 */
function project() {
  const root = makeTmpRoot();
  roots.push(root);
  const id = add(root, ['--type', 'feature', '--priority', 'Major', '--title', 'The fixture card']);
  const briefFile = addBrief(root, id, 'fixture');
  fs.writeFileSync(
    path.join(briefDir(root), path.basename(briefFile)),
    ['# The fixture brief', '', '## Acceptance criteria', '', ...CRITERIA.map((c) => `- [ ] ${c}`), ''].join('\n'),
    'utf8'
  );
  assert.strictEqual(
    runCli(root, ['note', id, '--section', 'Worker report', '--text', '-'], REPORT).status,
    0,
    'the fixture report must reach the card'
  );
  return { root, id, brief: `${id}-01` };
}

/** Run the subcommand with the model variables pointed at a fixture. */
function reviewCli(root, args, fixture, extraEnv = {}) {
  return runCliAsync(root, ['acceptance-review', ...args], undefined, {
    [URL_ENV]: fixture ? fixture.baseUrl : undefined,
    [MODEL_ENV]: fixture ? 'fixture-model' : undefined,
    [TIMEOUT_ENV]: '20000',
    ...extraEnv,
  });
}

const auditFile = (root) => review.auditPath(root);
const readAudit = (root) =>
  fs.existsSync(auditFile(root))
    ? fs
        .readFileSync(auditFile(root), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

// ---------- reading the two halves of the context ----------

describe('the criteria come out of the brief whole (T-0350)', () => {
  it('folds the continuation lines of a wrapped criterion into one string', () => {
    const criteria = review.extractCriteria(
      [
        '## Acceptance criteria',
        '',
        '- [ ] With a board running and a `ready` task whose prerequisites are closed,',
        '      `start` transitions it and a session appears in the registry.',
        '- [ ] The guide carries the exit-code table.',
      ].join('\n')
    );
    assert.deepStrictEqual(criteria, [
      'With a board running and a `ready` task whose prerequisites are closed, `start` transitions it and a session appears in the registry.',
      'The guide carries the exit-code table.',
    ]);
  });

  // The mistake this guards is not hypothetical: 207 of this repository's 276
  // briefs are CRLF, and every one of them read as ZERO criteria until the split
  // took `\r?` — which is not a parse error, it is a run that says there is
  // nothing to read about a brief with eight criteria in it.
  it('reads a CRLF brief, which most of this project\'s briefs are', () => {
    const lf = ['## Acceptance criteria', '', '- [ ] One.', '- [ ] Two.'].join('\n');
    assert.deepStrictEqual(review.extractCriteria(lf.replace(/\n/g, '\r\n')), ['One.', 'Two.']);
    assert.deepStrictEqual(review.extractCriteria(lf), ['One.', 'Two.']);
  });

  it('takes the section under either spelling of the heading, decorated or not', () => {
    const body = ['', '- [ ] Один.', '- [ ] Два.'].join('\n');
    for (const heading of [
      '## Acceptance criteria',
      '## Критерии приёмки',
      '## Критерии приемки',
      '## Критерии приёмки (проверены по факту)',
      '# Acceptance Criteria',
    ]) {
      assert.deepStrictEqual(review.extractCriteria(heading + body), ['Один.', 'Два.'], heading);
    }
  });

  it('stops at the next heading of the same level, and ignores boxes outside the section', () => {
    const criteria = review.extractCriteria(
      [
        '## Scope',
        '',
        '- [ ] Not a criterion: this is the scope list.',
        '',
        '## Acceptance criteria',
        '',
        '- [ ] The real one.',
        '',
        '### A note inside the section',
        '',
        '- [ ] The other real one.',
        '',
        '## Out of scope',
        '',
        '- [ ] Not a criterion either.',
      ].join('\n')
    );
    assert.deepStrictEqual(criteria, ['The real one.', 'The other real one.']);
  });

  it('a brief with no such heading yields nothing rather than a guess', () => {
    assert.deepStrictEqual(review.extractCriteria('# A brief\n\n- [ ] A box under no heading.'), []);
  });
});

describe('the report comes out of the card (T-0350)', () => {
  it('is every worker-report section, rework rounds included, and nothing else', () => {
    const description = [
      'The statement of work.',
      '',
      '### Worker report',
      'Round one said this.',
      '',
      '### Review verdict',
      'Returned for rework.',
      '',
      '### Worker report - rework after review 1',
      'Round two said that.',
    ].join('\n');
    const report = review.extractReport(description);
    assert.match(report, /Round one said this\./);
    assert.match(report, /Round two said that\./);
    assert.doesNotMatch(report, /Returned for rework/, 'a verdict is not the worker\'s report');
    assert.doesNotMatch(report, /The statement of work/, 'nor is the statement');
  });

  it('a card with no report yields the empty string, which the CLI refuses on', () => {
    assert.strictEqual(review.extractReport('Just a statement of work.'), '');
  });
});

// ---------- the quote check ----------

describe('a quote is checked against the report (T-0350)', () => {
  it('accepts the same sentence wrapped differently or written without its markdown', () => {
    const report = '**The honest answer** is that `git diff main -- server/`\nis empty.';
    assert.ok(review.quoteOccursIn('The honest answer is that git diff main -- server/ is empty.', report));
  });

  it('rejects a sentence that is not there, however plausible', () => {
    assert.ok(!review.quoteOccursIn(FABRICATED_QUOTE, REPORT));
  });

  it('rejects a paraphrase of a sentence that is there', () => {
    assert.ok(review.quoteOccursIn(REAL_QUOTE, REPORT), 'the real one must pass, or this proves nothing');
    assert.ok(
      !review.quoteOccursIn('The renderer builds each row out of the criteria list, not out of the answer', REPORT),
      'a rewording is not a quote'
    );
  });

  // The empty string is a substring of every string, so an empty quote would
  // make the check pass on nothing at all — the fixture-proves-itself failure of
  // T-0182, in the one place where it would be invisible.
  it('rejects an empty quote, which would otherwise occur in everything', () => {
    assert.ok(!review.quoteOccursIn('', REPORT));
    assert.ok(!review.quoteOccursIn('   ', REPORT));
  });
});

// ---------- a row per criterion ----------

describe('every criterion gets a row, whatever the model returned (T-0350)', () => {
  const criteria = ['One.', 'Two.', 'Three.'];
  const report = 'The text about one. The text about three.';

  it('a criterion the model never mentioned is a row saying so, not a silence', () => {
    const { rows } = review.alignRows(
      [{ criterion: 1, addressed: true, [QUOTE]: 'The text about one.' }],
      criteria,
      report
    );
    assert.strictEqual(rows.length, 3);
    assert.deepStrictEqual(
      rows.map((r) => r.finding),
      [FINDINGS.addressed, FINDINGS.noRow, FINDINGS.noRow]
    );
  });

  it('a duplicate row is used once and reported as an anomaly', () => {
    const { rows, anomalies } = review.alignRows(
      [
        { criterion: 1, addressed: true, [QUOTE]: 'The text about one.' },
        { criterion: 1, addressed: false, [QUOTE]: '' },
      ],
      criteria,
      report
    );
    assert.strictEqual(rows[0].finding, FINDINGS.addressed, 'the first answer stands');
    assert.strictEqual(anomalies.length, 1);
    assert.match(anomalies[0], /more than one row for criterion 1/);
  });

  it('a row numbered outside the list is dropped and reported, never rendered as a criterion', () => {
    const { rows, anomalies } = review.alignRows(
      [
        { criterion: 9, addressed: true, [QUOTE]: 'The text about one.' },
        { criterion: 0, addressed: true, [QUOTE]: 'The text about one.' },
        { criterion: 'two', addressed: true, [QUOTE]: 'The text about one.' },
      ],
      criteria,
      report
    );
    assert.strictEqual(rows.length, 3, 'the row count follows the criteria, never the answer');
    assert.ok(rows.every((r) => r.finding === FINDINGS.noRow));
    assert.strictEqual(anomalies.length, 3);
  });

  it('coverage claimed with a quote that is not in the report is refused, not shown', () => {
    const { rows } = review.alignRows(
      [{ criterion: 2, addressed: true, [QUOTE]: 'A sentence from nowhere.' }],
      criteria,
      report
    );
    assert.strictEqual(rows[1].finding, FINDINGS.quoteNotFound);
    assert.strictEqual(rows[1].quote, 'A sentence from nowhere.', 'the refused text is kept, to be shown as refused');
  });

  // The dominant failure mode of the two models this was measured on: asked to
  // quote the report, they copy the CRITERION back. The text is real, it is in
  // the prompt, and it is evidence of nothing — so the haystack is the report and
  // only the report.
  it('the criterion copied back is not evidence, however verbatim it is', () => {
    const { rows } = review.alignRows(
      [{ criterion: 1, addressed: true, [QUOTE]: 'One.' }],
      criteria,
      report
    );
    assert.strictEqual(rows[0].finding, FINDINGS.quoteNotFound);
  });

  it('coverage claimed with no quote at all is its own refusal', () => {
    const { rows } = review.alignRows([{ criterion: 3, addressed: true, [QUOTE]: '   ' }], criteria, report);
    assert.strictEqual(rows[2].finding, FINDINGS.noQuote);
  });

  it('a criterion the model answered "no" to carries no quote onward', () => {
    const { rows } = review.alignRows(
      [{ criterion: 1, addressed: false, [QUOTE]: 'The text about one.' }],
      criteria,
      report
    );
    assert.strictEqual(rows[0].finding, FINDINGS.noTextFound);
    assert.strictEqual(rows[0].quote, '');
  });
});

// ---------- an answer space with no echo in it (T-0358) ----------

describe('the paragraph locator: an echo is not expressible, not merely caught', () => {
  const PARA_REPORT = [
    'Branch: `task/T-0001-fixture`.',
    '',
    'The refusal path was written first.',
    '',
    '```',
    'EXIT=0',
    '',
    'tests 12',
    '```',
    '',
    'A row appears for every criterion.',
  ].join('\n');
  const PARA_CRITERIA = ['The command refuses when nothing is configured.', 'A row appears for every criterion.'];
  const paragraph = review.contractByName('paragraph');
  const withStance = review.contractByName('paragraph+stance');

  it('a blank line splits paragraphs and a fenced block stays one', () => {
    // The fence matters because a listing is where a report puts its evidence. A
    // blank line inside one would cut it into fragments, and a citation of
    // "paragraph 4" would then point at half a table.
    const paragraphs = review.splitParagraphs(PARA_REPORT);
    assert.strictEqual(paragraphs.length, 4);
    assert.match(paragraphs[2], /^```[\s\S]*tests 12[\s\S]*```$/);
    assert.strictEqual(paragraphs[3], 'A row appears for every criterion.');
  });

  it('the numbers in the prompt are the numbers the lookup uses', () => {
    // The one way this contract can be silently wrong: the prompt numbers the
    // paragraphs one way and the reader splits them another, so every citation
    // points at neighbouring text and every answer still validates. Both sides
    // are checked against each other rather than each against itself.
    const user = paragraph.buildMessages({ criteria: PARA_CRITERIA, report: PARA_REPORT })[1].content;
    const paragraphs = review.splitParagraphs(PARA_REPORT);
    paragraphs.forEach((text, i) => {
      assert.ok(user.includes(`[${i + 1}] ${text}`), `paragraph ${i + 1} is not printed under its own number`);
      const { rows } = review.alignRows(
        [{ criterion: 1, addressed: true, [review.PARAGRAPH_FIELD]: i + 1 }],
        PARA_CRITERIA,
        PARA_REPORT,
        paragraph
      );
      assert.strictEqual(rows[0].quote, text, `citing ${i + 1} looked up a different paragraph`);
    });
  });

  it('no answer in the space renders the criterion, which is what makes an echo unwritable', () => {
    // The claim of the whole contract, asserted rather than asserted-about. The
    // answer space is the integers; every one of them from 1 to N resolves to a
    // paragraph of the REPORT, and none of them resolves to the criterion. There
    // is no value the model could send that renders the question back at it.
    const paragraphs = review.splitParagraphs(PARA_REPORT);
    for (let n = 1; n <= paragraphs.length; n++) {
      const { rows } = review.alignRows(
        [{ criterion: 1, addressed: true, [review.PARAGRAPH_FIELD]: n }],
        PARA_CRITERIA,
        PARA_REPORT,
        paragraph
      );
      assert.strictEqual(rows[0].finding, FINDINGS.addressed);
      assert.ok(review.quoteOccursIn(rows[0].quote, PARA_REPORT), `paragraph ${n} is not in the report`);
      assert.ok(
        !review.quoteOccursIn(PARA_CRITERIA[0], rows[0].quote),
        `paragraph ${n} rendered the criterion back`
      );
    }
    // And the schema does not admit a string, so there is nothing to copy into.
    const schema = paragraph.responseFormat({ criteria: PARA_CRITERIA, report: PARA_REPORT });
    const props = schema.json_schema.schema.properties.rows.items.properties;
    assert.strictEqual(props[review.PARAGRAPH_FIELD].type, 'integer');
    assert.strictEqual(props[review.QUOTE_FIELD], undefined, 'the quote field must not still be there');
  });

  it('a criterion copied into the field earns no credit, because it is not a number', () => {
    // The mistake this guards: a reader that fell back to string handling would
    // put the echo back into the answer space through the back door.
    const { rows } = review.alignRows(
      [{ criterion: 1, addressed: true, [review.PARAGRAPH_FIELD]: PARA_CRITERIA[0] }],
      PARA_CRITERIA,
      PARA_REPORT,
      paragraph
    );
    assert.strictEqual(rows[0].finding, FINDINGS.noQuote);
    assert.strictEqual(rows[0].quote, '');
  });

  it('a paragraph the report does not have is refused, and says which one was named', () => {
    const { rows } = review.alignRows(
      [{ criterion: 1, addressed: true, [review.PARAGRAPH_FIELD]: 99 }],
      PARA_CRITERIA,
      PARA_REPORT,
      paragraph
    );
    assert.strictEqual(rows[0].finding, FINDINGS.paragraphNotFound);
    assert.strictEqual(rows[0].paragraph, 99);
    assert.strictEqual(rows[0].quote, '', 'nothing is rendered for a paragraph that is not there');
  });

  it('and 0 is the honest "nothing addresses this", not a refused claim', () => {
    const { rows } = review.alignRows(
      [{ criterion: 1, addressed: false, [review.PARAGRAPH_FIELD]: 0 }],
      PARA_CRITERIA,
      PARA_REPORT,
      paragraph
    );
    assert.strictEqual(rows[0].finding, FINDINGS.noTextFound);
  });

  it('the third verdict is a split of coverage, not a third kind of gap', () => {
    const rowFor = (stance) =>
      review.alignRows(
        [{ criterion: 1, addressed: true, [review.PARAGRAPH_FIELD]: 2, [review.STANCE_FIELD]: stance }],
        PARA_CRITERIA,
        PARA_REPORT,
        withStance
      ).rows[0];
    const claims = rowFor(review.STANCE.claimsDone);
    const declares = rowFor(review.STANCE.declaresNotDone);
    assert.strictEqual(claims.finding, FINDINGS.addressed);
    assert.strictEqual(declares.finding, FINDINGS.declaredNotDone);
    assert.notStrictEqual(claims.finding, declares.finding, 'the two must be distinguishable');
    // Both cite the same paragraph and both are coverage: a worker declaring a
    // criterion unmet is doing the right thing and must not read as a gap.
    assert.strictEqual(declares.quote, claims.quote);
    assert.strictEqual(review.summarise([declares]).unaddressed, 0);
    assert.strictEqual(review.summarise([declares]).declaredNotDone, 1);
    assert.strictEqual(review.summarise([claims]).addressed, 1);
  });

  it('a contract that did not ask for a stance ignores one that arrives anyway', () => {
    // Otherwise a model volunteering the field would change the reading of a run
    // recorded under a contract that never asked the question.
    const { rows } = review.alignRows(
      [
        {
          criterion: 1,
          addressed: true,
          [review.PARAGRAPH_FIELD]: 2,
          [review.STANCE_FIELD]: review.STANCE.declaresNotDone,
        },
      ],
      PARA_CRITERIA,
      PARA_REPORT,
      paragraph
    );
    assert.strictEqual(rows[0].finding, FINDINGS.addressed);
  });

  it('every contract is a real one, and an unknown name is refused rather than defaulted', () => {
    for (const [name, contract] of Object.entries(review.CONTRACTS)) {
      assert.strictEqual(contract.name, name);
      const messages = contract.buildMessages({ criteria: PARA_CRITERIA, report: PARA_REPORT });
      assert.strictEqual(messages.length, 2);
      // The one sentence every wording of this prompt has said and must go on
      // saying: the question is coverage, never correctness. The wordings differ
      // in almost everything else, which is why the shared assertion is this and
      // not a phrase that happens to be in the current one.
      assert.match(messages[0].content, /not judging whether the work was done/);
      assert.ok(messages[1].content.includes(PARA_CRITERIA[0]), `${name} does not hand over the criteria`);
      const schema = contract.responseFormat({ criteria: PARA_CRITERIA, report: PARA_REPORT });
      const required = schema.json_schema.schema.properties.rows.items.required;
      assert.ok(required.includes('criterion') && required.includes('addressed'));
      assert.ok(required.includes(contract.quoteField || review.PARAGRAPH_FIELD), `${name}: no locator field`);
      assert.strictEqual(required.includes(review.STANCE_FIELD), Boolean(contract.stance));
    }
    assert.throws(() => review.contractByName('paragraph+guessing'), /no such contract/);
    assert.strictEqual(review.contractByName(review.DEFAULT_CONTRACT).name, review.DEFAULT_CONTRACT);
  });
});

// ---------- reading what came back ----------

describe('the answer is read, or the call fails (T-0350)', () => {
  it('takes the rows out of a fenced or think-wrapped answer', () => {
    const rows = [{ criterion: 1, addressed: false, [QUOTE]: '' }];
    for (const text of [
      JSON.stringify({ rows }),
      '```json\n' + JSON.stringify({ rows }) + '\n```',
      '<think>weighing it up</think>' + JSON.stringify({ rows }),
    ]) {
      const read = review.readAnswer(text);
      assert.ok(read.ok, text.slice(0, 30));
      assert.deepStrictEqual(read.rows, rows);
    }
  });

  it('an answer that is not JSON, or JSON of the wrong shape, is a failure and not an empty reading', () => {
    for (const text of ['', 'I had a look and it seems fine', '{"verdict":"all good"}', '{"rows":"none"}']) {
      assert.strictEqual(review.readAnswer(text).ok, false, JSON.stringify(text));
    }
  });
});

// ---------- the operation, against a fixture ----------

describe('the operation over a fixture endpoint (T-0350)', () => {
  const criteria = ['One.', 'Two.'];
  const report = 'The text about one.';

  function client(fixture) {
    return createModelClient({
      configured: true,
      reason: '',
      baseUrl: fixture.baseUrl,
      model: 'fixture-model',
      timeoutMs: 20000,
      warnings: [],
    });
  }

  it('asks for a json_schema, and puts both halves of the context in the prompt', async () => {
    const fixture = await startFixture(() =>
      rowsCompletion([
        { criterion: 1, addressed: true, [QUOTE]: 'The text about one.' },
        { criterion: 2, addressed: false, [QUOTE]: '' },
      ])
    );
    const result = await review.reviewAcceptance({ client: client(fixture), criteria, report, card: 'T-0001' });
    assert.ok(result.ok);
    const sent = fixture.requests[0].body;
    assert.strictEqual(sent.response_format.type, 'json_schema', 'json_object is not a cheaper version of it');
    assert.strictEqual(sent.response_format.json_schema.strict, true);
    const prompt = sent.messages.map((m) => m.content).join('\n');
    assert.match(prompt, /1\. One\./);
    assert.match(prompt, /2\. Two\./);
    assert.match(prompt, /The text about one\./);
    assert.strictEqual(sent.temperature, 0, 'two runs over one card must not disagree for style');
  });

  it('a truncated answer is a failed call, not a page of criteria nothing addresses', async () => {
    const fixture = await startFixture(() =>
      rowsCompletion([{ criterion: 1, addressed: true, [QUOTE]: 'The text about one.' }], 'length')
    );
    const result = await review.reviewAcceptance({ client: client(fixture), criteria, report, card: 'T-0001' });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'truncated');
  });

  it('an endpoint that is not there is a failed call and never an exception', async () => {
    const result = await review.reviewAcceptance({
      client: createModelClient({
        configured: true,
        reason: '',
        // A port nothing is listening on: the fixture above is closed after each
        // test, so this address answers nothing for the length of this one.
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'fixture-model',
        timeoutMs: 3000,
        warnings: [],
      }),
      criteria,
      report,
      card: 'T-0001',
    });
    assert.strictEqual(result.ok, false);
    assert.ok(result.reason);
  });

  it('an empty criteria list or an empty report is the caller\'s bug and throws', async () => {
    const fixture = await startFixture(() => rowsCompletion([]));
    await assert.rejects(
      () => review.reviewAcceptance({ client: client(fixture), criteria: [], report, card: 'T-0001' }),
      TypeError
    );
    await assert.rejects(
      () => review.reviewAcceptance({ client: client(fixture), criteria, report: '  ', card: 'T-0001' }),
      TypeError
    );
    assert.strictEqual(fixture.requests.length, 0, 'and nothing was asked');
  });
});

// ---------- the marking ----------

describe('every rendering carries the marking (T-0350)', () => {
  // The exact words, so that softening them is a failing test rather than an
  // edit. This is the user's boundary and not a label the code may reword.
  it('is the string the user set, character for character', () => {
    assert.strictEqual(MARKING, 'AI-INFERRED / UNVERIFIED');
  });

  const ok = {
    marking: MARKING,
    ok: true,
    card: 'T-0001',
    brief: 'T-0001-01',
    model: 'fixture-model',
    endpoint: 'http://example.invalid/v1',
    ms: 12,
    rows: [{ index: 1, criterion: 'One.', finding: FINDINGS.addressed, quote: 'The text about one.' }],
    summary: review.summarise([{ finding: FINDINGS.addressed }]),
    anomalies: [],
  };
  const failed = { ...ok, ok: false, state: 'unavailable', reason: 'timeout', detail: 'no answer in time' };

  it('appears in the text of a successful reading, and says what may not be done with it', () => {
    const text = review.renderText(ok);
    assert.match(text, /AI-INFERRED \/ UNVERIFIED/);
    assert.match(text, /Nothing here may change a verdict, close or reopen a card/);
    assert.match(text, /declare a criterion met or\nunmet, become evidence, or trigger execution/);
    assert.match(text, /It does not say\nwhether anything was done/);
  });

  // A failure printed bare is a place where the boundary goes unstated, and it is
  // the place a reader is most likely to skim.
  it('appears in the text of a FAILED reading too', () => {
    assert.match(review.renderText(failed), /AI-INFERRED \/ UNVERIFIED/);
  });

  it('appears in both JSON documents', () => {
    assert.strictEqual(review.renderJson(ok).marking, MARKING);
    assert.strictEqual(review.renderJson(failed).marking, MARKING);
    assert.match(review.renderJson(ok).notice, /Nothing here may change a verdict/);
  });

  // The scan is over the ROWS, not the whole page: the notice above them says
  // "declare a criterion met or unmet" in order to FORBID it, and a scan that
  // could not tell the two apart would have to be deleted the first time
  // somebody strengthened the notice.
  //
  // The third verdict (T-0358) puts one verdict word into a row on purpose, and
  // it is allowed only ATTRIBUTED: `addressed — REPORT SAYS NOT DONE` is a
  // statement about the report, never about the work. The two attributed phrases
  // are removed by name before the scan runs, so the scan keeps every tooth it
  // had — a bare "not done" in the very same row is still caught.
  const ATTRIBUTED = [/REPORT SAYS NOT DONE/g, /addressed by text saying it was NOT done/g];
  const VERDICT_WORDS = [/\bunmet\b/i, /\bmet\b/i, /\bnot done\b/i, /\bfail(s|ed)?\b/i, /\bsatisfied\b/i];

  function verdictWordsIn(text) {
    const rows = text.split('\n').filter((line) => /^\s*\d+\s|^ {5,}[>!]/.test(line));
    assert.ok(rows.length >= 2, 'the scan found no rows to scan');
    const offences = [];
    for (const line of rows) {
      let stripped = line;
      for (const phrase of ATTRIBUTED) stripped = stripped.replace(phrase, '');
      for (const word of VERDICT_WORDS) if (word.test(stripped)) offences.push(`${word} in ${line.trim()}`);
    }
    return offences;
  }

  it('the words of the output are about coverage and never about correctness', () => {
    const text = review.renderText({
      ...ok,
      rows: [
        { index: 1, criterion: 'One.', finding: FINDINGS.noTextFound, quote: '' },
        { index: 2, criterion: 'Two.', finding: FINDINGS.quoteNotFound, quote: FABRICATED_QUOTE },
        { index: 3, criterion: 'Three.', finding: FINDINGS.declaredNotDone, quote: 'The text about three.' },
      ],
      summary: review.summarise([
        { finding: FINDINGS.noTextFound },
        { finding: FINDINGS.quoteNotFound },
        { finding: FINDINGS.declaredNotDone },
      ]),
    });
    assert.deepStrictEqual(verdictWordsIn(text), []);
    assert.match(text, /NO TEXT FOUND/);
    assert.match(text, /QUOTE NOT IN REPORT/);
    // And the one verdict word that IS printed is printed attributed.
    assert.match(text, /addressed — REPORT SAYS NOT DONE/);
  });

  it('and the scan that says so would catch the same word unattributed', () => {
    // Without this the case above is satisfied by a scan that strips too much:
    // `REPORT SAYS NOT DONE` is removed by name, so a row that dropped the
    // attribution and said only "NOT DONE" has to come back as an offence.
    const text = review.renderText({
      ...ok,
      rows: [
        { index: 1, criterion: 'One.', finding: FINDINGS.noTextFound, quote: '' },
        { index: 2, criterion: 'Two.', finding: FINDINGS.addressed, quote: 'this criterion is not done' },
      ],
      summary: review.summarise([{ finding: FINDINGS.noTextFound }, { finding: FINDINGS.addressed }]),
    });
    assert.deepStrictEqual(verdictWordsIn(text).length, 1, 'an unattributed verdict word must be found');
  });

  it('a refused quote is never rendered under the word that means verified', () => {
    const doc = review.renderJson({
      ...ok,
      rows: [{ index: 1, criterion: 'One.', finding: FINDINGS.quoteNotFound, quote: FABRICATED_QUOTE }],
      summary: review.summarise([{ finding: FINDINGS.quoteNotFound }]),
    });
    assert.strictEqual(doc.criteria[0].quote, '', 'a consumer reading `quote` gets verified text or nothing');
    assert.strictEqual(doc.criteria[0].refusedQuote, FABRICATED_QUOTE);
  });
});

// ---------- the CLI, end to end ----------

describe('acceptance-review from the CLI (T-0350)', () => {
  it('with no model configured it refuses, calls nothing and writes nothing', async () => {
    const { root, id } = project();
    // A fixture is started and handed to nobody: if the command dialled a default
    // endpoint the request would land here, which is what turned an earlier
    // convenience into a live call against the machine's own Ollama (T-0347).
    const unused = await startFixture(() => completion('{"rows":[]}'));
    const before = fs.readFileSync(backlogPath(root));

    const res = await reviewCli(root, [id], null);
    assert.strictEqual(res.status, 5, res.stderr);
    assert.match(res.stderr, new RegExp(URL_ENV));
    assert.match(res.stderr, new RegExp(MODEL_ENV));
    assert.strictEqual(unused.requests.length, 0, 'an unconfigured command dialled something');
    assert.deepStrictEqual(fs.readFileSync(backlogPath(root)), before, 'doc/backlog.md changed');
    assert.strictEqual(fs.existsSync(auditFile(root)), false, 'a call that never happened was audited');
  });

  it('--json says the same refusal as one document on stdout, and prints nothing else there', async () => {
    const { root, id } = project();
    const res = await reviewCli(root, [id, '--json'], null);
    assert.strictEqual(res.status, 5);
    const doc = JSON.parse(res.stdout);
    assert.strictEqual(doc.ok, false);
    assert.strictEqual(doc.reason, 'not-configured');
    assert.strictEqual(doc.marking, MARKING);
  });

  // Seven criteria, and the fixture answers about two of them — one truthfully,
  // one with a quote it invented. Every number below is therefore something the
  // command produced and not something the fixture handed it.
  it('prints one row for each of the seven criteria, however few the model answered', async () => {
    const { root, id } = project();
    const fixture = await startFixture(() =>
      rowsCompletion([
        { criterion: 2, addressed: true, [QUOTE]: REAL_QUOTE },
        { criterion: 4, addressed: true, [QUOTE]: FABRICATED_QUOTE },
      ])
    );
    const res = await reviewCli(root, [id, '--json'], fixture);
    assert.strictEqual(res.status, 0, res.stderr);
    const doc = JSON.parse(res.stdout);

    assert.strictEqual(doc.criteria.length, CRITERIA.length);
    assert.deepStrictEqual(
      doc.criteria.map((c) => c.index),
      [1, 2, 3, 4, 5, 6, 7]
    );
    assert.deepStrictEqual(
      doc.criteria.map((c) => c.criterion),
      CRITERIA,
      'the rows are the criteria, in the brief\'s own order and words'
    );
    assert.deepStrictEqual(
      doc.criteria.map((c) => c.finding),
      [
        FINDINGS.noRow,
        FINDINGS.addressed,
        FINDINGS.noRow,
        FINDINGS.quoteNotFound,
        FINDINGS.noRow,
        FINDINGS.noRow,
        FINDINGS.noRow,
      ]
    );
    assert.strictEqual(doc.summary.total, CRITERIA.length);
    assert.strictEqual(doc.summary.addressed, 1);
    assert.strictEqual(doc.summary.unaddressed, 6);
  });

  it('the human output names every criterion exactly once and carries the marking', async () => {
    const { root, id } = project();
    const fixture = await startFixture(() =>
      rowsCompletion(CRITERIA.map((_, i) => ({ criterion: i + 1, addressed: true, [QUOTE]: REAL_QUOTE })))
    );
    const res = await reviewCli(root, [id], fixture);
    assert.strictEqual(res.status, 0, res.stderr);
    for (const criterion of CRITERIA) {
      const seen = res.stdout.split(criterion).length - 1;
      assert.strictEqual(seen, 1, `"${criterion.slice(0, 30)}…" appears ${seen} times`);
    }
    assert.match(res.stdout, /AI-INFERRED \/ UNVERIFIED/);
  });

  // The criterion this whole design turns on. The fixture claims coverage of
  // every criterion with a sentence that was never in the report; nothing in the
  // output may present any of it as evidence.
  it('a fabricated quote is caught rather than rendered', async () => {
    const { root, id } = project();
    const fixture = await startFixture(() =>
      rowsCompletion(CRITERIA.map((_, i) => ({ criterion: i + 1, addressed: true, [QUOTE]: FABRICATED_QUOTE })))
    );
    const res = await reviewCli(root, [id, '--json'], fixture);
    assert.strictEqual(res.status, 0, res.stderr);
    const doc = JSON.parse(res.stdout);
    assert.strictEqual(doc.summary.addressed, 0, 'not one invented claim survived as coverage');
    assert.strictEqual(doc.summary.quoteNotFound, CRITERIA.length);
    assert.ok(
      doc.criteria.every((c) => c.quote === '' && c.refusedQuote === FABRICATED_QUOTE),
      'the invented text may only appear under a name that says it was refused'
    );

    const human = await reviewCli(root, [id], fixture);
    assert.match(human.stdout, /QUOTE NOT IN REPORT/);
    assert.match(human.stdout, /does NOT occur in the report/);
    assert.strictEqual(human.stdout.includes('addressed  '), false, 'nothing here is addressed');
  });

  it('and the same fixture telling the truth is believed, or the case above proves nothing', async () => {
    const { root, id } = project();
    const fixture = await startFixture(() =>
      rowsCompletion([{ criterion: 1, addressed: true, [QUOTE]: REAL_QUOTE }])
    );
    const doc = JSON.parse((await reviewCli(root, [id, '--json'], fixture)).stdout);
    assert.strictEqual(doc.criteria[0].finding, FINDINGS.addressed);
    assert.strictEqual(doc.criteria[0].quote, REAL_QUOTE);
  });

  it('leaves doc/backlog.md byte-identical on a run that worked and on one that did not', async () => {
    const { root, id } = project();
    const before = fs.readFileSync(backlogPath(root));

    const good = await startFixture(() => rowsCompletion([{ criterion: 1, addressed: false, [QUOTE]: '' }]));
    assert.strictEqual((await reviewCli(root, [id], good)).status, 0);
    assert.deepStrictEqual(fs.readFileSync(backlogPath(root)), before, 'a successful run wrote to the backlog');

    const bad = await startFixture(() => ({ status: 500, body: { error: 'no' } }));
    const failed = await reviewCli(root, [id], bad);
    assert.strictEqual(failed.status, 11, failed.stdout);
    assert.deepStrictEqual(fs.readFileSync(backlogPath(root)), before, 'a failed run wrote to the backlog');
    assert.match(failed.stderr, /AI-INFERRED \/ UNVERIFIED/, 'even a failure is marked');
  });

  it('writes one audit line per call, with the named fields and none of the answer', async () => {
    const { root, id, brief } = project();
    const fixture = await startFixture(() =>
      rowsCompletion([{ criterion: 1, addressed: true, [QUOTE]: REAL_QUOTE }])
    );
    assert.strictEqual((await reviewCli(root, [id], fixture)).status, 0);

    const lines = readAudit(root);
    assert.strictEqual(lines.length, 1);
    const record = lines[0];
    assert.strictEqual(record.operation, 'acceptance-review');
    assert.strictEqual(record.provider, 'openai-compatible');
    assert.strictEqual(record.model, 'fixture-model');
    assert.strictEqual(record.endpoint, fixture.baseUrl);
    assert.strictEqual(record.card, id);
    assert.strictEqual(record.brief, brief);
    assert.strictEqual(record.criteria, CRITERIA.length);
    assert.strictEqual(record.status, 'ok');
    assert.ok(Number.isFinite(record.ms));
    assert.match(record.at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    // The absence is the point: the record says a call happened, not what it
    // said. A quote or a criterion in this file is model prose kept on disk
    // beside the project's own records, which is what "store the answer nowhere"
    // exists to prevent.
    const raw = fs.readFileSync(auditFile(root), 'utf8');
    assert.strictEqual(raw.includes(REAL_QUOTE), false, 'the audit line carries the answer');
    for (const criterion of CRITERIA) assert.strictEqual(raw.includes(criterion), false, criterion);
    assert.strictEqual(raw.includes('addressed'), false);
  });

  it('a failed call is audited too, as a failure, and still without an answer', async () => {
    const { root, id } = project();
    const bad = await startFixture(() => completion('not json at all'));
    assert.strictEqual((await reviewCli(root, [id], bad)).status, 11);
    const [record] = readAudit(root);
    assert.strictEqual(record.status, 'failed');
    assert.strictEqual(record.reason, 'unreadable');
    assert.strictEqual(fs.readFileSync(auditFile(root), 'utf8').includes('not json at all'), false);
  });

  it('two runs append, so the record of the first is not overwritten by the second', async () => {
    const { root, id } = project();
    const fixture = await startFixture(() => rowsCompletion([{ criterion: 1, addressed: false, [QUOTE]: '' }]));
    assert.strictEqual((await reviewCli(root, [id], fixture)).status, 0);
    assert.strictEqual((await reviewCli(root, [id], fixture)).status, 0);
    assert.strictEqual(readAudit(root).length, 2);
  });
});

describe('acceptance-review refuses what it cannot read (T-0350)', () => {
  it('a card with no worker report, rather than an empty reading', async () => {
    const root = makeTmpRoot();
    roots.push(root);
    const id = add(root, ['--type', 'feature', '--priority', 'Major', '--title', 'No report yet']);
    const file = addBrief(root, id, 'fixture');
    fs.writeFileSync(
      path.join(briefDir(root), path.basename(file)),
      ['## Acceptance criteria', '', '- [ ] Something.'].join('\n'),
      'utf8'
    );
    const fixture = await startFixture(() => rowsCompletion([]));
    const res = await reviewCli(root, [id], fixture);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /Worker report/);
    assert.strictEqual(fixture.requests.length, 0, 'it asked anyway');
  });

  it('a brief with no criteria, naming both headings it looked for', async () => {
    const root = makeTmpRoot();
    roots.push(root);
    const id = add(root, ['--type', 'feature', '--priority', 'Major', '--title', 'A brief with no criteria']);
    addBrief(root, id, 'fixture');
    assert.strictEqual(runCli(root, ['note', id, '--section', 'Worker report', '--text', 'Done.'], undefined).status, 0);
    const fixture = await startFixture(() => rowsCompletion([]));
    const res = await reviewCli(root, [id], fixture);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /Acceptance criteria/);
    assert.strictEqual(fixture.requests.length, 0);
  });

  // Reading a report against the wrong criteria list produces a page of "NO TEXT
  // FOUND" that looks exactly like a finding, which is why this is refused and
  // not guessed at.
  it('a card with two briefs, until --brief says which', async () => {
    const { root, id } = project();
    const second = addBrief(root, id, 'second');
    fs.writeFileSync(
      path.join(briefDir(root), path.basename(second)),
      ['## Acceptance criteria', '', '- [ ] The second brief\'s only criterion.'].join('\n'),
      'utf8'
    );
    const fixture = await startFixture(() => rowsCompletion([{ criterion: 1, addressed: false, [QUOTE]: '' }]));

    const refused = await reviewCli(root, [id], fixture);
    assert.strictEqual(refused.status, 1);
    assert.match(refused.stderr, /--brief/);
    assert.strictEqual(fixture.requests.length, 0);

    const chosen = await reviewCli(root, [id, '--brief', `${id}-02`, '--json'], fixture);
    assert.strictEqual(chosen.status, 0, chosen.stderr);
    assert.strictEqual(JSON.parse(chosen.stdout).criteria.length, 1);
  });

  it('a brief the card does not link, and an id that is not a task', async () => {
    const { root, id } = project();
    const wrongBrief = await reviewCli(root, [id, '--brief', 'T-9999-01'], null);
    assert.strictEqual(wrongBrief.status, 1);
    assert.match(wrongBrief.stderr, /does not link/);

    const notAnId = await reviewCli(root, ['nonsense'], null);
    assert.strictEqual(notAnId.status, 1);
    assert.match(notAnId.stderr, /not a task id/);

    const missing = await reviewCli(root, ['T-9999'], null);
    assert.strictEqual(missing.status, 1);
    assert.match(missing.stderr, /not found/);
  });

  it('an unknown flag, with the usage line', async () => {
    const { root, id } = project();
    const res = await reviewCli(root, [id, '--store'], null);
    assert.strictEqual(res.status, 1);
    assert.match(res.stderr, /has no flag --store/);
    assert.match(res.stderr, /usage: node tools\/task\.mjs acceptance-review/);
  });
});
