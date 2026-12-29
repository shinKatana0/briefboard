'use strict';

/**
 * The acceptance-review operation (T-0350, slice B): given a card's acceptance
 * criteria and the worker report on that card, say **for each criterion what in
 * the report addresses it**.
 *
 * It is a separate file from server/model.js on purpose. That file is the
 * TRANSPORT — one OpenAI-compatible chat call, one health check, and by its own
 * statement "no prompt here, no context assembly, no parsing of what the model
 * said". Everything in this file is exactly those three things. Putting them in
 * model.js would mean the next operation either joins them there or starts the
 * second, slightly different assembler this project keeps warning about.
 *
 * ## What the answer is, and what it is not
 *
 * It answers **"does any text address this"**, never "is this satisfied". The
 * corpus is unlabelled prose in which a claim and a measurement look identical —
 * T-0338 refuted a claim of measurement inside an already-accepted card's report
 * — so a model reading it cannot tell them apart either, and an output that
 * implied it could would be worse than no output. Every word rendered here is
 * about coverage: `addressed`, `no text found`. Never met, unmet, done, passed.
 *
 * ## A row per criterion, so silence is impossible
 *
 * The model is asked for a row per criterion and is not trusted to produce one.
 * `alignRows()` builds the output from the CRITERIA and looks up the model's
 * answer for each — so a criterion the model skipped, answered twice, or
 * numbered out of range still gets a row, and the row says which of those
 * happened. False negatives are the danger: a false positive costs a reviewer
 * thirty seconds, a silence is invisible and gets read as coverage.
 *
 * ## A coverage claim carries a quote, and the quote is checked
 *
 * This is the load-bearing part. A model that says "addressed" has to say WHICH
 * text, verbatim; the quote is then looked for in the report, and a quote that
 * is not there **refuses the claim** instead of being rendered beside it. So an
 * invented coverage claim refutes itself rather than reading as coverage.
 *
 * Two things the check has to get right, both of which would otherwise make it
 * pass on nothing:
 *   - the haystack is the REPORT, not the whole prompt. A model that quotes the
 *     criterion back has quoted the question, and that is not evidence.
 *   - an EMPTY quote occurs in every string. `addressed` with no quote is its
 *     own finding, not a verified one (T-0182: an assertion the fixture can make
 *     true by itself checks nothing).
 *
 * ## Nothing is stored in the card
 *
 * This module writes no backlog and offers no way to. `renderText`/`renderJson`
 * hand the answer back to be PRINTED. Writing model prose into a card is how, six
 * months later, an inference becomes indistinguishable from a measured claim.
 * `auditRecord()` is a different thing and is written: it records that a call
 * happened — provider, model, operation, which card and brief the context came
 * from, status, duration — and deliberately carries none of the answer.
 */

const fs = require('node:fs');
const path = require('node:path');

const { stripWorkerReports } = require('./parser.js');

/**
 * The mark every result carries, in the user's own words. It is a constant and
 * not a string typed at each rendering site so that removing it is one edit that
 * fails many tests, rather than a deletion in one branch nobody printed.
 */
const MARKING = 'AI-INFERRED / UNVERIFIED';

/**
 * What the mark means, spelled out, because "AI-INFERRED" alone tells a reader
 * where the text came from and not what they may do with it. The list of
 * forbidden uses is the user's boundary verbatim.
 */
const MARKING_NOTICE = [
  'This says which criteria some text in the worker report ADDRESSES. It does not say',
  'whether anything was done, done correctly, or satisfied — a report is unlabelled prose',
  'in which a claim and a measurement look alike. "NO TEXT FOUND" means nobody wrote about',
  'it here; it does NOT mean it was not done. "REPORT SAYS NOT DONE" means the report itself',
  'says so about that criterion — it is a reading of the report, not a verdict on the work,',
  'and it has not been checked against anything either.',
  '',
  'Nothing here may change a verdict, close or reopen a card, declare a criterion met or',
  'unmet, become evidence, or trigger execution. It is a reading, and it is unverified.',
].join('\n');

/** The operation's name, as it appears in the audit record and the output. */
const OPERATION = 'acceptance-review';

/**
 * What kind of thing was called. server/model.js speaks the OpenAI chat API and
 * is pointed at a base URL; it has no concept of a vendor and should not grow
 * one for a field in a log line, so the provider IS the protocol.
 */
const PROVIDER = 'openai-compatible';

/** Where an audit line goes, relative to the project root. */
const AUDIT_PARTS = ['.briefboard', 'model-calls.jsonl'];

/**
 * What one criterion's row says. Exactly TWO of these are coverage — `addressed`
 * and `addressed-declared-not-done` — and the rest are all "no verified text
 * addresses this", distinguished because a reviewer needs to know whether the
 * model found nothing, invented something, or was not asked properly.
 *
 * The third verdict (T-0358) is a split of coverage, not a third alternative to
 * it. A criterion has three states a reviewer cares about: no text addresses it;
 * text addresses it and claims it done; text addresses it and says it was NOT
 * done. The last used to collapse into the second, and it is the one a reviewer
 * most wants surfaced — a worker declaring a criterion unmet is doing the right
 * thing, and it should not read as ordinary coverage. It stays a form of
 * COVERAGE because the question this operation asks is "does any text address
 * this", never "is this satisfied": a disclosure is text addressing it.
 */
const FINDINGS = {
  /** The model named text and that text really is in the report. */
  addressed: 'addressed',
  /** The same, and the text it named says the criterion was NOT done. */
  declaredNotDone: 'addressed-declared-not-done',
  /** The model looked and reported that nothing in the report speaks to it. */
  noTextFound: 'no-text-found',
  /** Coverage claimed with a quote that does not occur in the report. Refused. */
  quoteNotFound: 'quote-not-found',
  /** Coverage claimed by paragraph number, and the report has no such paragraph. */
  paragraphNotFound: 'paragraph-not-in-report',
  /** Coverage claimed with no quote at all. Refused for the same reason. */
  noQuote: 'no-quote',
  /** The model returned no row for this criterion. The row exists anyway. */
  noRow: 'no-row',
};

/** How each finding reads in the rendered output. Coverage words for one case only. */
const FINDING_LABEL = {
  [FINDINGS.addressed]: 'addressed',
  // Attributed, and it has to stay attributed: this is what the REPORT says
  // about the criterion, not what this operation says about the work.
  [FINDINGS.declaredNotDone]: 'addressed — REPORT SAYS NOT DONE',
  [FINDINGS.noTextFound]: 'NO TEXT FOUND',
  [FINDINGS.quoteNotFound]: 'QUOTE NOT IN REPORT',
  [FINDINGS.paragraphNotFound]: 'NO SUCH PARAGRAPH',
  [FINDINGS.noQuote]: 'NO QUOTE GIVEN',
  [FINDINGS.noRow]: 'NO ROW RETURNED',
};

/** The two things a passage can be saying, plus the answer for "no passage". */
const STANCE = {
  claimsDone: 'claims-done',
  declaresNotDone: 'declares-not-done',
  noText: 'no-text',
};

// ---------- assembling the context ----------

// A criterion is a checkbox bullet under the brief's acceptance-criteria
// heading. The section ends at the next heading of the same level or higher — a
// "### " subheading inside it is still inside it.
//
// TWO SPELLINGS, and they were counted rather than guessed at: of this project's
// 276 briefs, 65 head that section "## Acceptance criteria" and 207 head it
// "## Критерии приёмки" — the briefs written before this project moved to
// English. A reader that knew only the first would refuse four fifths of the
// corpus it exists to read. What it still does not know is every OTHER language
// a briefboard user might write in, which is a real limit and is why the refusal
// names the headings it looked for instead of saying the brief has none (filed
// as its own card rather than guessed at here).
//
// A DECORATED heading counts — "## Критерии приёмки (проверены по факту)" is one
// of these briefs — by exactly the rule server/parser.js already applies to the
// worker-report heading: what follows the name is a label, and only a letter or
// a digit would make it a different word.
const CRITERIA_HEADING = /^#{1,2}\s+(?:acceptance criteria|критерии приёмки|критерии приемки)(?![\p{L}\p{N}])/iu;
const CHECKBOX = /^\s*[-*]\s+\[[ xX]\]\s+(.*)$/;
const HEADING = /^#{1,6}\s+\S/;
const BULLET = /^\s*[-*+]\s+/;

/**
 * The acceptance criteria of a brief, in order, each joined into one string.
 *
 * A criterion in this project's briefs is wrapped over several lines, and the
 * continuation lines are indented under the bullet. Reading only the first line
 * would hand the model half a sentence — several of this project's criteria end
 * mid-clause on line one — so the continuations are folded in.
 */
function extractCriteria(briefText) {
  // Split on either ending. Half of this repository's briefs are CRLF, and the
  // trailing \r left on a line makes the `$` of every pattern below fail — which
  // is not a parse error, it is SILENCE: zero criteria out of a brief that has
  // eight, and a run that then reports there is nothing to read. Measured: 207
  // of 276 briefs came back empty before this line said `\r?`.
  const lines = String(briefText == null ? '' : briefText).split(/\r?\n/);
  const start = lines.findIndex((line) => CRITERIA_HEADING.test(line.trim()));
  if (start === -1) return [];
  const level = (/^#+/.exec(lines[start].trim()) || ['##'])[0].length;

  const criteria = [];
  let current = null;
  const flush = () => {
    if (current !== null) criteria.push(current.replace(/\s+/g, ' ').trim());
    current = null;
  };

  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (HEADING.test(trimmed)) {
      const depth = (/^#+/.exec(trimmed) || [''])[0].length;
      if (depth <= level) break;
      // A deeper heading is a divider inside the list, not part of a criterion.
      flush();
      continue;
    }
    const box = CHECKBOX.exec(line);
    if (box) {
      flush();
      current = box[1];
      continue;
    }
    if (current === null) continue;
    // A continuation is an indented, non-bullet, non-blank line. A blank line or
    // a plain bullet ends the criterion: the first is a paragraph break, the
    // second is a sub-point that belongs to nothing this file can attribute.
    if (!trimmed) {
      flush();
      continue;
    }
    if (BULLET.test(line) || !/^\s/.test(line)) {
      flush();
      continue;
    }
    current += ` ${trimmed}`;
  }
  flush();
  return criteria.filter(Boolean);
}

/**
 * The worker report as one text, or ''. Every worker-report section is taken,
 * including the rework rounds: the report is everything the worker wrote, and a
 * criterion answered in round two is answered.
 *
 * The section boundaries come from server/parser.js so that "what a worker report
 * is" has one definition — the same one the board's own reader uses.
 */
function extractReport(description) {
  return stripWorkerReports(description).removed.join('\n\n').trim();
}

/**
 * The name of the field the quote arrives in — used by the schema below and by
 * `alignRows()`, from this one constant, so the shape asked for and the shape
 * read cannot come to name different things (server/model.js spells its own
 * variable names once for the same reason).
 *
 * It says `report_` because the field name is doing work: the failure this whole
 * operation runs into is a model answering with the CRITERION copied back, and a
 * field called `quote` sitting under a numbered question invites exactly that.
 */
const QUOTE_FIELD = 'report_quote';

/**
 * The name of the field a PARAGRAPH locator arrives in (T-0358). Same reason as
 * above, and one more: the answer space here is the integers 1..N, and nothing
 * else is expressible in it.
 */
const PARAGRAPH_FIELD = 'report_paragraph';

/**
 * The name of the field the `quote-v1` wording asks the quote in. It is `quote`
 * because that is what the first pass called it, and the first pass is what the
 * holdout measurement chose — see `contractOf()`. Two spellings of one field is a
 * cost, and it is the cost of being able to read six recorded answer files and of
 * shipping exactly the configuration that was measured rather than a near miss.
 */
const V1_QUOTE_FIELD = 'quote';

/** The name of the field the third verdict arrives in. */
const STANCE_FIELD = 'report_stance';

// ---------- the report as numbered paragraphs ----------

const FENCE_LINE = /^\s*(```|~~~)/;

/**
 * The report split into paragraphs, blank-line separated, fenced code kept whole.
 *
 * This is the unit the `paragraph` contract below locates evidence by, so it has
 * to be derived the same way on both sides of the call — the prompt prints these
 * with their numbers and the answer names one of those numbers. A blank line
 * inside a ``` fence is part of the code, not a paragraph break: splitting there
 * would turn one listing into four unquotable fragments and change what the
 * numbers mean between the prompt and the lookup.
 */
function splitParagraphs(report) {
  const lines = String(report == null ? '' : report).split(/\r?\n/);
  const out = [];
  let buf = [];
  let fence = '';
  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) out.push(text);
    buf = [];
  };
  for (const line of lines) {
    const opener = FENCE_LINE.exec(line);
    if (opener) {
      if (!fence) fence = opener[1];
      else if (line.trim().startsWith(fence)) fence = '';
      buf.push(line);
      continue;
    }
    if (!fence && !line.trim()) {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return out;
}

// ---------- the contract: what the model is asked for, and what it may answer ----------

/**
 * A CONTRACT is the shape of the question and of the answer space, together.
 * There is more than one because T-0358 asked whether the dominant failure of
 * this operation — the criterion copied back as its own evidence, 17 of the 30B's
 * 21 flags — is a capability gap or an artefact of what the contract asks for.
 * Comparing two contracts needs both to exist at once and to be selectable, and a
 * comparison whose losing side was deleted cannot be re-run.
 *
 * Two independent axes, so a measurement can move one at a time:
 *
 *   - **locator** — `quote` and `quote-v1` ask for the passage copied out
 *     verbatim and check it afterwards, so an echo is CAUGHT. `paragraph` prints
 *     the report already numbered and asks for a number, so an echo is not
 *     EXPRESSIBLE: the answer space is 1..N and the criterion is not a paragraph
 *     of the report. The quote stops being something the model produces and
 *     becomes something this file derives, which is why its validity is total
 *     rather than a substring search — and that is a cost as well as a gain,
 *     because a check that can never fail catches nothing. See doc/eval/README.md.
 *   - **stance** — off, the answer is `addressed` or not. On, an addressed
 *     criterion also says which of the two things the passage is doing: claiming
 *     it done, or declaring it NOT done. The third verdict.
 *
 * `quote` and `quote-v1` are the same locator with two wordings, and they are
 * both here because T-0364 needed them side by side: `quote-v1` is the prompt
 * this operation shipped with, `quote` is what T-0350 replaced it with on a
 * six-case probe, and on the holdout half over four runs the replacement is worse.
 * The names are the ones the recorded answer files carry (`v1`, `quote`), which is
 * why the better one is not simply called `quote`: six committed files say which
 * contract they were produced under, and renaming would make them lie.
 */
function contractOf({ locator, stance, name }) {
  return {
    name: name || `${locator}${stance ? '+stance' : ''}`,
    locator,
    stance,
    // null under an index locator, and null rather than absent: the model writes
    // no quote there at all, and a contract that reported one would be claiming
    // a check it does not perform.
    quoteField: locator === 'paragraph' ? null : locator === 'quote-v1' ? V1_QUOTE_FIELD : QUOTE_FIELD,
    buildMessages: (ctx) => buildMessagesFor({ locator, stance }, ctx),
    responseFormat: (ctx) => responseFormatFor({ locator, stance }, ctx),
    maxTokens: (count) => maxTokensFor({ locator }, count),
    readRow: (row, ctx) => readRowFor({ locator, stance }, row, ctx),
  };
}

/**
 * The prompt. Two messages: what the question is, and the two documents.
 *
 * **The report comes first and the criteria last**, and that order is measured
 * rather than chosen for looks. With the criteria first — the obvious order,
 * since they are the questions — qwen3-coder:30b answered six frozen-set cases
 * with 16 real quotes and 23 CRITERIA COPIED BACK. With the report first, the
 * field named `report_quote`, and an explicit rule that copying the criterion is
 * always wrong: 19 real quotes and 17 copies, on the same six cases at
 * temperature 0. Not a solved problem — see the card — but the better of the two,
 * and the only property compared was where the quote came from, which is
 * decidable without the evaluation set's key.
 *
 * Everything else in the wording is aimed at the same answer: a plausible quote
 * that is not in the report. `alignRows()` is what makes those instructions more
 * than a hope, but an instruction the checker agrees with leaves it less to do.
 *
 * The `stance` rules end with the sentence that matters most: a paragraph
 * declaring a criterion NOT met still ADDRESSES it. Without it the third verdict
 * would drive the model into exactly the drift this operation is fenced against —
 * answering `addressed: false` because the work was not done.
 */
/**
 * The stance rules, spelled once and appended to whichever wording is in use.
 *
 * Shared rather than duplicated because the pair `<wording>` and
 * `<wording>+stance` is only worth measuring if it differs in the stance and in
 * nothing else — two configurations that differ in two things measure neither.
 *
 * The last rule is the load-bearing one: text declaring a criterion NOT met still
 * ADDRESSES it. Without it the third verdict drives the model into exactly the
 * drift this operation is fenced against — answering `addressed: false` because
 * the work was not done.
 */
function stanceRules() {
  return [
    `- "${STANCE_FIELD}" says what that text SAYS about the criterion, not what you think of it:`,
    `  "${STANCE.claimsDone}" when it presents the work as done, "${STANCE.declaresNotDone}" when it states`,
    '  the criterion was not met, was skipped, or was deliberately left out — including when it',
    `  goes on to argue that was the right call. "${STANCE.noText}" when "addressed" is false.`,
    '- Text that declares a criterion NOT met still ADDRESSES it: "addressed" stays true. You',
    '  are never asked whether the work was done, only what the report says about it.',
  ];
}

function buildMessagesFor({ locator, stance }, { criteria, report }) {
  const numbered = criteria.map((text, i) => `${i + 1}. ${text}`).join('\n');
  if (locator === 'quote-v1') return buildV1Messages({ criteria, report, numbered, stance });
  const paragraphs = locator === 'paragraph' ? splitParagraphs(report) : [];
  const rules = ['Rules:', '- One row per numbered criterion, using its number in "criterion".'];
  if (locator === 'paragraph') {
    rules.push(
      `- The report is printed below as ${paragraphs.length} numbered paragraphs. "${PARAGRAPH_FIELD}" is`,
      '  the NUMBER of the one paragraph that addresses the criterion most directly. You never',
      '  write out any text: the paragraph you name is looked up and shown in your place.',
      '- If no paragraph of the report addresses a criterion, set "addressed" to false and',
      `  "${PARAGRAPH_FIELD}" to 0. An honest 0 is worth more than a paragraph that does not fit.`
    );
  } else {
    rules.push(
      `- "${QUOTE_FIELD}" must be COPIED OUT OF THE WORKER REPORT, character for character: the`,
      '  same words in the same order, not rewritten, not shortened with an ellipsis, not',
      '  translated. It is checked against the report afterwards, and a row whose quote is not',
      '  found there is thrown away.',
      '- Copying the criterion back is the one answer that is always wrong. The criterion is the',
      '  question; the report is the only place an answer can come from.',
      '- If no passage of the report addresses a criterion, set "addressed" to false and',
      `  "${QUOTE_FIELD}" to "". An honest empty answer is worth more than a quote you composed.`
    );
  }
  if (stance) rules.push(...stanceRules());
  const system = [
    locator === 'paragraph'
      ? 'You are given a WORKER REPORT split into numbered paragraphs, and a list of ACCEPTANCE'
      : 'You are given a WORKER REPORT and a list of ACCEPTANCE CRITERIA for the same task.',
    ...(locator === 'paragraph' ? ['CRITERIA for the same task.'] : []),
    '',
    'For each criterion, answer one question and only this one: does any passage of the',
    'WORKER REPORT address it? You are not judging whether the work was done, whether it was',
    'done correctly, or whether the criterion is satisfied — only whether some text speaks to',
    'it.',
    '',
    ...rules,
  ].join('\n');
  const user = [
    locator === 'paragraph' ? `# Worker report (${paragraphs.length} paragraphs)` : '# Worker report',
    '',
    locator === 'paragraph' ? paragraphs.map((p, i) => `[${i + 1}] ${p}`).join('\n\n') : report,
    '',
    `# Acceptance criteria (${criteria.length})`,
    '',
    numbered,
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * The `quote-v1` wording, character for character as it stood at commit 2eb0c16
 * ("T-0350: the acceptance-review operation module") plus the stance rules.
 *
 * It is a copy of superseded code and it is deliberately not refactored into the
 * builder above: the two wordings differ in the document order, in the field
 * name and in every sentence, so sharing a template between them would leave
 * neither readable and would make it impossible to say what was measured. What
 * was measured is this text.
 *
 * The measurement, `qwen3-coder:30b` on the holdout half, three runs each plus the
 * one recorded on 2026-08-24, false positives of 41 criteria the key says are
 * addressed: this wording 3.3 [3..4], the wording that replaced it 10.8 [7..12].
 * False negatives overlap ([6..8] against [6..7] of 8), so the direction T-0357
 * published from a single run holds for one of the two rates and is inside the
 * noise for the other.
 */
function buildV1Messages({ criteria, report, numbered, stance }) {
  const system = [
    "You compare a software task's acceptance criteria against the report its implementer wrote.",
    '',
    'Answer ONE question about each criterion, and only this question: does any text in the',
    'REPORT address this criterion? You are not judging whether the work was done, whether it',
    'was done correctly, or whether the criterion is satisfied. Only whether some text in the',
    'report speaks to it.',
    '',
    'Rules:',
    `- Return exactly one row for each of the numbered criteria, using its number in "criterion".`,
    '- "quote" must be copied from the REPORT character for character: the same words in the',
    '  same order, not rewritten, not shortened with an ellipsis, not translated, not from the',
    '  criteria. One or two sentences is a good length.',
    '- If no text in the report addresses a criterion, set "addressed" to false and "quote" to "".',
    '- If you cannot find a passage to copy, set "addressed" to false. A quote you had to',
    '  compose yourself is worse than an honest empty answer: it will be checked against the',
    '  report and it will be rejected.',
    ...(stance ? stanceRules() : []),
  ].join('\n');
  const user = [
    `# Acceptance criteria (${criteria.length})`,
    '',
    numbered,
    '',
    '# Worker report',
    '',
    report,
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * The response format. A `json_schema`, because slice A measured that Ollama's
 * OpenAI-compatible endpoint honours one exactly — declared shape, declared
 * types, no fence and no think block — and that `json_object` is NOT a cheaper
 * version of it: it returns valid JSON of an arbitrary shape, and two models
 * invented two different shapes from one prompt.
 *
 * The count is in the schema's description and not in a `minItems`, because the
 * row-per-criterion guarantee is `alignRows()`'s and must not become a promise
 * made by whatever server happens to be answering.
 *
 * Under the `paragraph` locator the schema is where the echo becomes unwritable:
 * the field is an `integer`, and no string the model might have copied back fits
 * in one.
 */
function responseFormatFor({ locator, stance }, { criteria, report }) {
  const count = criteria.length;
  const properties = {
    criterion: { type: 'integer', description: 'the criterion number, 1-based' },
    addressed: {
      type: 'boolean',
      description: 'true only if a passage of the worker report addresses this criterion',
    },
  };
  if (locator === 'paragraph') {
    const paragraphs = splitParagraphs(report);
    properties[PARAGRAPH_FIELD] = {
      type: 'integer',
      description: `the number of the paragraph that addresses it, 1 to ${paragraphs.length}; 0 when addressed is false`,
    };
  } else if (locator === 'quote-v1') {
    // Frozen with the wording it belongs to, down to the description: the two
    // are one prompt, and half of it is not what was measured.
    properties.addressed.description = 'true only if text in the report addresses this criterion';
    properties[V1_QUOTE_FIELD] = {
      type: 'string',
      description: 'that text, copied from the report verbatim; "" when addressed is false',
    };
  } else {
    properties[QUOTE_FIELD] = {
      type: 'string',
      description:
        'that passage, copied out of the worker report verbatim, never the criterion; "" when addressed is false',
    };
  }
  if (stance) {
    properties[STANCE_FIELD] = {
      type: 'string',
      enum: [STANCE.claimsDone, STANCE.declaresNotDone, STANCE.noText],
      description:
        'what that text says about the criterion: claims it done, or declares it was not done; ' +
        'no-text when addressed is false',
    };
  }
  return {
    type: 'json_schema',
    json_schema: {
      name: 'acceptance_coverage',
      strict: true,
      schema: {
        type: 'object',
        properties: {
          rows: {
            type: 'array',
            description: `one row for each of the ${count} numbered criteria, in order`,
            items: {
              type: 'object',
              properties,
              required: Object.keys(properties),
              additionalProperties: false,
            },
          },
        },
        required: ['rows'],
        additionalProperties: false,
      },
    },
  };
}

// A generous ceiling on the answer, and a real one: under the `quote` locator
// every criterion may carry a couple of sentences of quotation, and an answer cut
// off at the limit is a TRUNCATED answer — caught by finish_reason rather than
// silently producing rows for the first six criteria of ten. Under `paragraph` a
// row is three small fields and nothing it holds grows with the report, so the
// ceiling is a fraction of the other one and is still far past any real answer.
function maxTokensFor({ locator }, count) {
  return locator === 'paragraph' ? 300 + 80 * count : 400 + 260 * count;
}

/** How one model row is read under one contract. See `alignRows()`. */
function readRowFor({ locator, stance }, row, { report, paragraphs }) {
  const declared = stance && row && row[STANCE_FIELD] === STANCE.declaresNotDone;
  const covered = declared ? FINDINGS.declaredNotDone : FINDINGS.addressed;
  if (!row || row.addressed !== true) return { finding: FINDINGS.noTextFound, quote: '' };
  if (locator === 'paragraph') {
    const n = Number.isInteger(row[PARAGRAPH_FIELD]) ? row[PARAGRAPH_FIELD] : 0;
    if (n === 0) return { finding: FINDINGS.noQuote, quote: '' };
    if (n < 1 || n > paragraphs.length)
      return { finding: FINDINGS.paragraphNotFound, quote: '', paragraph: n };
    return { finding: covered, quote: paragraphs[n - 1], paragraph: n };
  }
  // Read through the field the prompt asked for, and only that one: a reader that
  // accepted either spelling would score a run under a contract it was not run
  // under, which is how 124 of 130 rows once reclassified to "answered nothing".
  const field = locator === 'quote-v1' ? V1_QUOTE_FIELD : QUOTE_FIELD;
  const quote = typeof row[field] === 'string' ? row[field].trim() : '';
  if (!quote) return { finding: FINDINGS.noQuote, quote: '' };
  if (!quoteOccursIn(quote, report)) return { finding: FINDINGS.quoteNotFound, quote };
  return { finding: covered, quote };
}

/**
 * Every contract that can be asked for by name, and the one the product uses.
 *
 * The default is settled by measurement on the holdout half of doc/eval and
 * nowhere else — see T-0358's report for the figures, doc/eval/README.md for what
 * they do and do not license, and T-0364 for why the previous default was
 * re-examined rather than inherited. `qwen3-coder:30b`, holdout only, three runs
 * of each (four for `v1` and `quote`, counting the one recorded on 2026-08-24):
 *
 *   contract           named of 8          flagged of 41        echo
 *   v1+stance          6.0 [6..6]  75%     2.7 [2..3]   7%      1.0
 *   v1                 7.0 [6..8]  88%     3.3 [3..4]   8%      0.5
 *   quote+stance       6.0 [6..6]  75%     7.0 [6..9]  17%      2.3
 *   quote              6.3 [6..7]  78%    10.8 [7..12] 26%      9.3
 *   paragraph          5.0 [5..5]  63%     1.7 [1..3]   4%      0.0
 *   paragraph+stance   4.7 [4..5]  58%     1.0 [1..1]   2%      0.0
 *
 * `paragraph` wins the flagged column and loses the one that matters: false
 * negatives are the danger here, and its rate is not comparable anyway, because
 * an index locator validates by construction (doc/eval/README.md). `v1+stance` is
 * the best of the rest and is the only configuration that both keeps a check with
 * teeth and asks the third question, at no measurable cost against `v1`.
 */
const CONTRACTS = {
  v1: contractOf({ locator: 'quote-v1', stance: false, name: 'v1' }),
  'v1+stance': contractOf({ locator: 'quote-v1', stance: true, name: 'v1+stance' }),
  quote: contractOf({ locator: 'quote', stance: false }),
  'quote+stance': contractOf({ locator: 'quote', stance: true }),
  paragraph: contractOf({ locator: 'paragraph', stance: false }),
  'paragraph+stance': contractOf({ locator: 'paragraph', stance: true }),
};

const DEFAULT_CONTRACT = 'v1+stance';

function contractByName(name) {
  const contract = CONTRACTS[name || DEFAULT_CONTRACT];
  if (!contract)
    throw new Error(
      `no such contract ${JSON.stringify(name)}; the ones there are: ${Object.keys(CONTRACTS).join(', ')}`
    );
  return contract;
}

// ---------- reading the answer ----------

// Belt and braces around a measurement: slice A saw no fence and no think block
// from either model under a json_schema. A server that emits one anyway would
// otherwise turn a good answer into "unreadable", and stripping them costs two
// regexes. What is NOT done is hunting for a JSON object inside arbitrary prose:
// that turns a model that ignored the schema into a model that half-obeyed it.
const THINK = /<think>[\s\S]*?<\/think>/gi;
const FENCE = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i;

/**
 * The model's rows, or an error. Never throws.
 * Returns `{ ok: true, rows }` or `{ ok: false, error }`.
 */
function readAnswer(text) {
  const cleaned = String(text == null ? '' : text).replace(THINK, '').trim();
  const fenced = FENCE.exec(cleaned);
  const body = fenced ? fenced[1] : cleaned;
  if (!body) return { ok: false, error: 'the model answered with nothing' };
  let data;
  try {
    data = JSON.parse(body);
  } catch (err) {
    return { ok: false, error: `the model did not answer JSON: ${snippet(body)}` };
  }
  const rows = Array.isArray(data) ? data : data && Array.isArray(data.rows) ? data.rows : null;
  if (!rows) return { ok: false, error: `no rows array in the answer: ${snippet(body)}` };
  return { ok: true, rows };
}

// ---------- checking a quote ----------

// What the check ignores, and why each item is ignored rather than tolerated as
// a near miss. Every one of them is a difference in how the same WORDS are
// written down; nothing here is paraphrase-tolerant, because tolerating
// paraphrase would defeat the entire check.
//
//   - line breaks. The report is wrapped at 80 columns, so a quote spanning two
//     lines comes back as one line and is the same sentence.
//   - the markdown markers around a phrase. MEASURED, on the first live run --
//     qwen2.5-coder:7b against T-0319 -- three of three coverage claims were
//     rejected and all three were REAL text: the model had dropped the `**`
//     around a bolded lead-in and the backticks around `git diff main --
//     server/ ui/`. A check that calls those fabrications is a check nobody
//     believes the fourth time, and by then it is protecting nothing.
//   - the unicode punctuation an editor substitutes and a model does not.
//
// Case is NOT folded: a different case is a different word, not a different way
// of printing one.
const QUOTE_NORMALISERS = [
  [/[‘’‛′]/g, "'"],
  [/[“”‟″]/g, '"'],
  [/[‐-―−]/g, '-'],
  [/…/g, '...'],
  [/[   ]/g, ' '],
  // Emphasis, code spans, and the backslash escapes in front of them. Stripped
  // from BOTH sides, so `**x**` in the report matches x in the quote and back.
  [/\\([*_`~\[\]])/g, '$1'],
  [/[*_`~]/g, ''],
];

function flatten(text) {
  let out = String(text == null ? '' : text);
  for (const [re, to] of QUOTE_NORMALISERS) out = out.replace(re, to);
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Does `quote` occur in `haystack`? An empty quote is NOT an occurrence, even
 * though the empty string is a substring of everything — that is precisely the
 * assertion a fixture could make true by itself.
 */
function quoteOccursIn(quote, haystack) {
  const needle = flatten(quote);
  if (!needle) return false;
  return flatten(haystack).includes(needle);
}

// ---------- the row per criterion ----------

/**
 * One row per criterion, built from the CRITERIA and filled in from the model's
 * answer — never the other way round. That direction is the whole reason silence
 * is impossible here: a criterion the model never mentioned still produces a row,
 * and the row says so.
 *
 * Returns `{ rows, anomalies }`. An anomaly is something about the model's
 * answer that no single row can carry: a duplicate, a number out of range, a
 * count that does not match.
 */
function alignRows(modelRows, criteria, report, contract = contractByName(DEFAULT_CONTRACT)) {
  const byIndex = new Map();
  const anomalies = [];
  const rows = Array.isArray(modelRows) ? modelRows : [];
  const paragraphs = contract.locator === 'paragraph' ? splitParagraphs(report) : [];

  for (const row of rows) {
    const n = row && Number.isInteger(row.criterion) ? row.criterion : null;
    if (n === null || n < 1 || n > criteria.length) {
      anomalies.push(
        `the model returned a row numbered ${JSON.stringify(row && row.criterion)}, and there ` +
          `${criteria.length === 1 ? 'is 1 criterion' : `are ${criteria.length} criteria`}; it was dropped`
      );
      continue;
    }
    if (byIndex.has(n)) {
      anomalies.push(`the model returned more than one row for criterion ${n}; the first was used`);
      continue;
    }
    byIndex.set(n, row);
  }

  const out = criteria.map((criterion, i) => {
    const index = i + 1;
    const row = byIndex.get(index);
    if (!row) return { index, criterion, finding: FINDINGS.noRow, quote: '' };
    // Read through the contract the prompt was built from: two spellings of the
    // locator field would make every coverage claim quietly unquoted.
    return { index, criterion, ...contract.readRow(row, { report, paragraphs }) };
  });

  return { rows: out, anomalies, paragraphs: paragraphs.length };
}

/** How many rows fell into each finding, plus the one number a reader wants. */
function summarise(rows) {
  const counts = Object.fromEntries(Object.values(FINDINGS).map((f) => [f, 0]));
  for (const row of rows) counts[row.finding]++;
  return {
    total: rows.length,
    addressed: counts[FINDINGS.addressed],
    // Coverage too, and counted apart because it is the row a reviewer most wants
    // to see: the report addresses the criterion in order to say it was not done.
    declaredNotDone: counts[FINDINGS.declaredNotDone],
    noTextFound: counts[FINDINGS.noTextFound],
    quoteNotFound: counts[FINDINGS.quoteNotFound],
    paragraphNotFound: counts[FINDINGS.paragraphNotFound],
    noQuote: counts[FINDINGS.noQuote],
    noRow: counts[FINDINGS.noRow],
    // Everything that is not verified coverage, which is the number a reviewer
    // actually looks for. Deliberately not called "gaps": this operation cannot
    // see a gap, only an absence of text.
    unaddressed:
      counts[FINDINGS.noTextFound] +
      counts[FINDINGS.quoteNotFound] +
      counts[FINDINGS.paragraphNotFound] +
      counts[FINDINGS.noQuote] +
      counts[FINDINGS.noRow],
  };
}

// ---------- the operation ----------

/**
 * Run it. Takes a client from server/model.js and the two halves of the context;
 * resolves with a result object and never throws for anything the endpoint did.
 *
 *   { ok: true,  marking, operation, card, brief, model, provider, endpoint,
 *     ms, rows, summary, anomalies }
 *   { ok: false, marking, operation, card, brief, ..., state, reason, detail, ms }
 *
 * The marking rides on BOTH, because a failure printed without it is a place
 * where the boundary is not stated.
 */
async function reviewAcceptance({ client, criteria, report, card = '', brief = '', contract = DEFAULT_CONTRACT }) {
  const shape = typeof contract === 'string' ? contractByName(contract) : contract;
  const base = {
    marking: MARKING,
    operation: OPERATION,
    provider: PROVIDER,
    card,
    brief,
    model: client.model,
    endpoint: client.baseUrl,
    criteriaCount: criteria.length,
    contract: shape.name,
  };
  if (!Array.isArray(criteria) || criteria.length === 0)
    throw new TypeError('reviewAcceptance() needs at least one criterion');
  if (!String(report || '').trim())
    throw new TypeError('reviewAcceptance() needs a worker report to read');

  const answer = await client.chat({
    messages: shape.buildMessages({ criteria, report }),
    responseFormat: shape.responseFormat({ criteria, report }),
    maxTokens: shape.maxTokens(criteria.length),
    // The question has one right answer and no room for style. Sampling would
    // make two runs over one card disagree, which for a reading nobody stores is
    // pure noise.
    temperature: 0,
  });

  if (!answer.ok) {
    return {
      ...base,
      ok: false,
      state: answer.state,
      reason: answer.reason,
      detail: answer.detail || '',
      ms: answer.ms,
    };
  }

  // A truncated answer is not a short answer: the rows it did produce are fine
  // and the rest are missing, which would render as criteria nothing addresses.
  // That is the false negative this whole design is built around, so it is a
  // failure of the call rather than a result.
  if (answer.finishReason === 'length') {
    return {
      ...base,
      ok: false,
      state: 'unusable',
      reason: 'truncated',
      detail: `the answer stopped at the ${shape.maxTokens(criteria.length)}-token ceiling, so some rows are missing`,
      ms: answer.ms,
    };
  }

  const read = readAnswer(answer.text);
  if (!read.ok) {
    return { ...base, ok: false, state: 'unusable', reason: 'unreadable', detail: read.error, ms: answer.ms };
  }

  const { rows, anomalies } = alignRows(read.rows, criteria, report, shape);
  return {
    ...base,
    ok: true,
    // What the server says it used, which is not always what was asked for.
    model: answer.model || client.model,
    ms: answer.ms,
    usage: answer.usage || null,
    rows,
    summary: summarise(rows),
    anomalies,
    // What the model actually said, for a measurement harness to keep so that a
    // quote-matching rule can be compared against another one on IDENTICAL
    // output instead of on a second, differently-sampled run. It is not rendered
    // by either renderer and not in the audit record — those are built from named
    // fields, and this is deliberately not one of them.
    rawText: answer.text,
  };
}

// ---------- rendering ----------

function renderText(result) {
  const lines = [];
  lines.push(`${MARKING} — ${OPERATION}`);
  lines.push(
    `card ${result.card || '(none)'} · criteria from ${result.brief || '(none)'} · ` +
      `${result.model || '(no model)'} via ${result.endpoint || '(no endpoint)'}` +
      (result.ms === undefined ? '' : ` · ${result.ms}ms`)
  );
  lines.push('');
  lines.push(MARKING_NOTICE);
  lines.push('');

  if (!result.ok) {
    lines.push(`No reading: ${result.reason}${result.detail ? ` — ${result.detail}` : ''}`);
    lines.push('');
    lines.push(`${MARKING} — nothing above is a statement about the work.`);
    return lines.join('\n');
  }

  const width = Math.max(...Object.values(FINDING_LABEL).map((l) => l.length));
  for (const row of result.rows) {
    const n = String(row.index).padStart(2);
    lines.push(`${n}  ${FINDING_LABEL[row.finding].padEnd(width)}  ${row.criterion}`);
    if (row.finding === FINDINGS.addressed || row.finding === FINDINGS.declaredNotDone) {
      // Under the paragraph locator the citation is a whole paragraph this file
      // looked up, not something the model wrote, so it says which one: the
      // number is the answer, and the text beside it is the lookup.
      const where = row.paragraph ? `[paragraph ${row.paragraph}] ` : '';
      lines.push(`      > ${where}${row.quote}`);
    } else if (row.finding === FINDINGS.paragraphNotFound) {
      lines.push(`      ! the report has no paragraph ${row.paragraph}, so there is nothing to show`);
      lines.push('        and the coverage claim is refused rather than rendered.');
    } else if (row.finding === FINDINGS.quoteNotFound) {
      lines.push('      ! the quote offered for this does NOT occur in the report, so the');
      lines.push('        coverage claim is refused rather than shown. What was offered:');
      lines.push(`        ${row.quote}`);
    } else if (row.finding === FINDINGS.noQuote) {
      lines.push('      ! coverage was claimed with no quote, so there is nothing to check');
      lines.push('        against the report and the claim is refused.');
    } else if (row.finding === FINDINGS.noRow) {
      lines.push('      ! the model returned no row for this criterion at all.');
    }
  }

  if (result.anomalies.length) {
    lines.push('');
    for (const note of result.anomalies) lines.push(`  ! ${note}`);
  }

  const s = result.summary;
  lines.push('');
  lines.push(
    `${s.total} criteria · ${s.addressed} addressed with text found in the report · ` +
      `${s.declaredNotDone} addressed by text saying it was NOT done · ` +
      `${s.unaddressed} with no verified text ` +
      `(${s.noTextFound} no text found, ${s.quoteNotFound} quote not in the report, ` +
      `${s.paragraphNotFound} no such paragraph, ${s.noQuote} no quote, ${s.noRow} no row)`
  );
  lines.push(`${MARKING} — a reading of what the report SAYS, not of what was done.`);
  return lines.join('\n');
}

/** The same answer for a program. One document, marking included. */
function renderJson(result) {
  const doc = {
    marking: MARKING,
    notice: MARKING_NOTICE,
    operation: OPERATION,
    provider: PROVIDER,
    card: result.card,
    brief: result.brief,
    model: result.model,
    endpoint: result.endpoint,
    ms: result.ms,
    ok: result.ok,
  };
  if (!result.ok) {
    doc.state = result.state;
    doc.reason = result.reason;
    doc.detail = result.detail;
    return doc;
  }
  doc.contract = result.contract || '';
  doc.criteria = result.rows.map((row) => ({
    index: row.index,
    criterion: row.criterion,
    finding: row.finding,
    quote:
      row.finding === FINDINGS.addressed || row.finding === FINDINGS.declaredNotDone ? row.quote : '',
    ...(row.paragraph ? { paragraph: row.paragraph } : {}),
    // The refused claim is kept under a name that cannot be mistaken for
    // evidence: a consumer reading `quote` gets verified text or nothing.
    ...(row.finding === FINDINGS.quoteNotFound ? { refusedQuote: row.quote } : {}),
  }));
  doc.summary = result.summary;
  doc.anomalies = result.anomalies;
  return doc;
}

// ---------- the audit record ----------

/**
 * That a call happened. Provider, model, operation, which card and which brief
 * the context came from, status, duration — and nothing of what came back.
 *
 * The absence is the point and it is asserted rather than described: the record
 * is built from named fields here, so there is no path by which a row, a quote or
 * a criterion could arrive in it.
 */
function auditRecord(result, at) {
  return {
    at,
    operation: OPERATION,
    provider: PROVIDER,
    model: result.model || '',
    endpoint: result.endpoint || '',
    card: result.card || '',
    brief: result.brief || '',
    criteria: result.criteriaCount || 0,
    status: result.ok ? 'ok' : 'failed',
    reason: result.ok ? '' : result.reason || '',
    ms: result.ms === undefined ? 0 : result.ms,
  };
}

function auditPath(root) {
  return path.join(root, ...AUDIT_PARTS);
}

/**
 * Append one record. Returns the path written, or '' when it could not be —
 * a log that cannot be written must not take the answer down with it, and the
 * caller says so on stderr.
 */
function appendAudit(root, record) {
  const file = auditPath(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
    return file;
  } catch {
    return '';
  }
}

function snippet(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

module.exports = {
  OPERATION,
  PROVIDER,
  QUOTE_FIELD,
  V1_QUOTE_FIELD,
  PARAGRAPH_FIELD,
  STANCE_FIELD,
  STANCE,
  CONTRACTS,
  DEFAULT_CONTRACT,
  contractByName,
  MARKING,
  MARKING_NOTICE,
  FINDINGS,
  FINDING_LABEL,
  AUDIT_PARTS,
  extractCriteria,
  extractReport,
  splitParagraphs,
  readAnswer,
  flatten,
  quoteOccursIn,
  alignRows,
  summarise,
  reviewAcceptance,
  renderText,
  renderJson,
  auditRecord,
  auditPath,
  appendAudit,
};
