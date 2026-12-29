'use strict';

/**
 * The durable human decision (Track B, B-04) and the store behind it.
 *
 * BriefBoard could already say that a criterion was found satisfied, on what
 * evidence, and when — and not by whom: a review row carries `brief`,
 * `criterion`, `hash`, `verdict`, `reasoning`, `evidence` and `reviewed`, and no
 * actor (server/parser.js, REVIEW_ROW_KEYS; T-0421 records the same absence from
 * the session side). And "a person looked at this and approved it" had no
 * durable representation at all: a lifecycle transition, an `answer` and a
 * review verdict are each a different statement.
 *
 * This file is that record, and it is four things on purpose (TRACK-B.md §7):
 *
 *   - it is NOT evidence. A decision carries no typed reference and no trust
 *     class, so recording an approval cannot manufacture an observation. Its
 *     `context` is one opaque string precisely because a typed reference is what
 *     an evidence entry IS;
 *   - it is NOT a review verdict. A reviewer finding criterion 3 satisfied is
 *     not a person approving the thing, and the two live in different stores,
 *     read by different readers that return different shapes;
 *   - it is NOT a lifecycle transition. Nothing here writes doc/backlog.md.
 *     `open`, `ready`, `done` and `cancelled` stay the orchestrator's, per
 *     agents/PROTOCOL.md, and this module opens no second route to them;
 *   - no model writes one. There is no route from server/model.js or
 *     server/acceptance-review.js to this file, asserted by a scan in
 *     tests/decision-record.test.js rather than by this sentence.
 *
 * THE ACTOR IS GIVEN AND NEVER INFERRED. There is deliberately no os.userInfo()
 * here, no git config read, no environment variable taken as identity and no
 * default: a decision attributed to a person who did not make it is worse than
 * an unattributed one, so an unnamed actor is refused and nothing is written.
 */

const fs = require('fs');
const path = require('path');
const { observeTaskFact } = require('./insights');

const {
  nowStamp,
  withFileLock,
  atomicWrite,
  FENCED_STORE_OPEN: FENCE_OPEN,
  FENCED_STORE_CLOSE: FENCE_CLOSE,
  readStoreText,
  parseFencedBlocks,
} = require('./parser');

// The three the specification permits. `defer` and `dismiss` are allowed by
// TRACK-B.md only if the product already has semantics for them, and it does
// not — a fourth verb here would be a lifecycle word arriving under another
// name, which is the boundary violation this track exists to prove against.
const DECISION_TYPES = Object.freeze(['approve', 'reject', 'note']);

// A subject names a KIND and an id. Two kinds, because the two things this
// board holds that a person decides about are its own tasks and the external
// items of the item contract (server/items.js) — and B-07 decides about an
// item, not a task, so a record that could only hang off a task would have to be
// redone there.
const SUBJECT_KINDS = Object.freeze(['task', 'item']);

// The keys this version writes and understands, in the order it writes them, so
// two records written a month apart differ only where they say different things.
// Anything else found in a stored record is reported as foreign and left alone
// (readDecision below) — the T-0095 rule the review record and the item store
// both already live by.
const DECISION_KEYS = Object.freeze(['actor', 'subject', 'type', 'reason', 'context', 'recorded']);
const SUBJECT_KEYS = Object.freeze(['kind', 'id']);

const DECISIONS_BASENAME = 'decisions.md';

const DECISIONS_PREAMBLE =
  '# Decisions\n\n' +
  '<!-- Explicit human decisions, appended by `node tools/task.mjs decision-record` and\n' +
  '     never rewritten. Each one names the actor who made it; the actor is given on the\n' +
  '     command line and is never inferred from the machine.\n' +
  '     A decision is not evidence, not a review verdict and not a lifecycle transition:\n' +
  "     nothing here moves a task's status, and nothing here is an observation. -->\n";

/**
 * The store sits beside the backlog, for the reason server/items.js gives for
 * its own: a decision is not a task, and a non-task block in doc/backlog.md
 * would be a second dialect in the one file every agent and every older
 * briefboard parses. `doc/backlog-archive.md` is the precedent — a sibling
 * file, same format family, written under the backlog's lock.
 *
 * A section on a task was the other candidate and it cannot carry this: a
 * decision about an external item has no task description to live in, and
 * splitting the record across two homes by subject kind would leave no single
 * reader able to return them in order.
 */
function decisionsPathFor(backlogPath) {
  return path.join(path.dirname(backlogPath), DECISIONS_BASENAME);
}

function badDecision(message) {
  const e = new Error(message);
  e.reason = 'invalid-decision';
  return e;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * `<kind>:<id>` as it is typed on the command line, e.g. `task:T-0007` or
 * `item:acme:incident-9`.
 *
 * Split on the FIRST colon only: a producer-assigned item id is opaque to this
 * board and may well carry colons of its own, and taking the last one would
 * quietly rename the thing being decided about.
 */
function parseSubject(raw) {
  if (!nonEmptyString(raw)) {
    throw badDecision(`--subject is required and names what the decision is about, as <${SUBJECT_KINDS.join('|')}>:<id>`);
  }
  const text = raw.trim();
  const at = text.indexOf(':');
  const kind = at === -1 ? text : text.slice(0, at);
  const id = at === -1 ? '' : text.slice(at + 1).trim();
  if (!SUBJECT_KINDS.includes(kind)) {
    throw badDecision(
      `${JSON.stringify(kind)} is not a subject kind; a decision is about ${SUBJECT_KINDS.join(' or ')}`
    );
  }
  if (!id) throw badDecision(`--subject ${JSON.stringify(text)} names a ${kind} and nothing to point at`);
  return { kind, id };
}

/**
 * How a decision names an external item: by its `item_id`, bare (T-0509).
 *
 * A function and not a field access, so the rule is written down in exactly one
 * place and a client cannot hold a second copy of it — server/items.js puts the
 * result on the read shape and nothing else constructs the spelling.
 *
 * The pair `(producer, item_id)` is identity for delivery (B-06 decision 1) and
 * the bare id is weaker. It is nonetheless what is in use: `decision-record
 * --subject item:...`, doc/decisions.md and the consumers reading them back all
 * name an item this way, and a board writing a subject its consumer cannot find
 * would defeat the point of recording one. What the weakness costs is recorded
 * instead of hidden — see `subject_ambiguous` in server/items.js.
 */
function itemSubjectId(item) {
  return isPlainObject(item) && typeof item.item_id === 'string' ? item.item_id.trim() : '';
}

/**
 * One record, validated. Throws rather than writing anything half-formed: every
 * caller of appendDecision() goes through here before the lock is taken.
 *
 * The ACTOR is checked first, and that order is deliberate. It is the one field
 * this card exists for, so a call that names nobody is refused for that reason
 * even when it is also wrong in some other way — a message about a missing
 * --type would send the reader off to fix the wrong thing.
 */
function buildDecisionRecord({ actor, subject, type, reason, context }) {
  if (!nonEmptyString(actor)) {
    throw badDecision(
      '--actor is required: the actor is given and never inferred, so there is no user name, ' +
        'git config or environment variable this could fall back to'
    );
  }
  const named = isPlainObject(subject) ? subject : parseSubject(subject);
  if (!SUBJECT_KINDS.includes(named.kind) || !nonEmptyString(named.id)) {
    throw badDecision(`a subject names one of ${SUBJECT_KINDS.join(', ')} and an id`);
  }
  if (!DECISION_TYPES.includes(type)) {
    throw badDecision(`--type must be one of: ${DECISION_TYPES.join(', ')}`);
  }
  const record = {
    actor: actor.trim(),
    subject: { kind: named.kind, id: named.id.trim() },
    type,
  };
  // Written only when there is one, for the reason `at` is on an evidence
  // reference: an empty key on every record is noise in a file people read by
  // eye, and an absent reason reads as absent rather than as an empty one.
  if (nonEmptyString(reason)) record.reason = reason.trim();
  // ONE OPAQUE STRING, and that is the point rather than a shortcut. A typed
  // reference — `<type>:<ref>`, with a class derived from the type — is what an
  // evidence entry is; giving a decision one would make recording an approval
  // manufacture an observation, which is exactly what TRACK-B.md §7 rule 4
  // forbids. What it holds is whatever the person decided against: a brief id, a
  // producer's item, a commit, a sentence.
  if (nonEmptyString(context)) record.context = context.trim();
  // What the BOARD observed: when the decision was recorded. Not "when it was
  // decided", which this program has no way to know and would be claiming.
  record.recorded = nowStamp();
  return record;
}

/**
 * One record as it is stored: a fenced JSON block, pretty-printed so a person
 * reading doc/decisions.md on GitHub can read it too.
 *
 * Pretty-printing is also what makes the block safe to append. Every line either
 * starts with a brace or with spaces, and every value sits inside a JSON string
 * where JSON.stringify has already turned a newline into an escape — so no
 * reason or context, however it was typed, can produce a line that closes the
 * fence or opens a heading.
 */
function formatDecisionRecord(record) {
  return `${FENCE_OPEN}\n${JSON.stringify(record, null, 2)}\n${FENCE_CLOSE}`;
}

/**
 * Validate, then append. Returns the record as it was written.
 *
 * Append-only: the existing text is read and added to, never rewritten, so a
 * second decision on the same subject leaves the first readable, in order, and a
 * field written by a version that knows more than this one cannot be lost by a
 * write it was not part of. Superseding is allowed when it is RECORDED as
 * superseding — a later record saying so — and never as a silent replacement.
 *
 * The lock is the backlog's, taken through withFileLock() on the backlog path:
 * the very mutex updateBacklog() holds, not a second scheme beside it, so a
 * decision write and a task write can never interleave. acceptItem() and
 * archiveClosedTasks() take it the same way for the same reason. updateBacklog()
 * itself is deliberately NOT used — it rewrites doc/backlog.md, and recording a
 * decision must leave that file byte-identical.
 */
function appendDecision(backlogPath, fields) {
  const record = buildDecisionRecord(fields);
  const file = decisionsPathFor(backlogPath);
  withFileLock(backlogPath, () => {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const head = (text.trim() ? text : DECISIONS_PREAMBLE).replace(/\s+$/, '');
    atomicWrite(file, `${head}\n\n${formatDecisionRecord(record)}\n`);
  });
  if (record.subject.kind === 'task' && (record.type === 'approve' || record.type === 'reject')) {
    observeTaskFact(path.dirname(path.dirname(backlogPath)),
      record.type === 'approve' ? 'approval_granted' : 'approval_denied', record.subject.id);
  }
  return { file, record };
}

/**
 * One record as this version reads it. Every field is checked against the shape
 * this version writes, and a field that fails the check reads as absent (null /
 * '') rather than as itself — readReviewRow()'s rule in server/parser.js, for
 * its reason: a `type` outside DECISION_TYPES is not a decision type, and
 * pretending otherwise is how a typo becomes an approval.
 *
 * `foreign` names the keys this build does not know and `raw` is where their
 * VALUES are still readable — the half a forward-compatibility promise is
 * worthless without.
 *
 * There is no `class` key here and no code that could add one. That absence is
 * the mechanism, not an oversight: a decision has no epistemic class because it
 * is not an observation, and a `"class"` planted in a stored block lands in
 * `foreign`, where it is visible and inert.
 */
function readDecision(raw) {
  const subject = isPlainObject(raw.subject) ? raw.subject : {};
  const kind = SUBJECT_KINDS.includes(subject.kind) ? subject.kind : null;
  const id = typeof subject.id === 'string' ? subject.id : '';
  return {
    actor: typeof raw.actor === 'string' ? raw.actor : '',
    subject: kind !== null && id !== '' ? { kind, id } : null,
    type: DECISION_TYPES.includes(raw.type) ? raw.type : null,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    context: typeof raw.context === 'string' ? raw.context : '',
    recorded: typeof raw.recorded === 'string' ? raw.recorded : '',
    foreign: Object.keys(raw).filter((k) => !DECISION_KEYS.includes(k)),
    subjectForeign: Object.keys(subject).filter((k) => !SUBJECT_KEYS.includes(k)),
    raw,
  };
}

/**
 * Every decision in the store, in the order it was recorded.
 *
 * The scan is `parseFencedBlocks()` in server/parser.js, shared with
 * server/items.js's `parseFencedRecords()` (T-0505) — the two loops this
 * replaced were identical and carried the same defect: a block truncated
 * mid-write could swallow a later, valid block whole, including a decision
 * already answered as recorded. See that function's own comment for the fix.
 * It is deliberately not parseReviewRecords(): that one is bound to
 * `### Review record N` headings inside a task's description, and pointing a
 * task-shaped reader at something deliberately not a task is what would make
 * the two records hard to tell apart.
 *
 * `unreadable` counts the fenced blocks this version could not parse — a
 * truncated block, a hand-edit that broke the JSON. A count and not a silent
 * skip, by the rule every reader in this project follows: a read that quietly
 * returns less looks exactly like a read that returned everything.
 */
function readDecisions(backlogPath) {
  const file = decisionsPathFor(backlogPath);
  // The same defect readItems() carried, in the same shape and fixed the same
  // way (T-0548): this store is read on the TASKS path too since T-0536, so an
  // unreadable doc/decisions.md escaped its handler exactly as an unreadable
  // doc/items.md did. Absent stays empty; unreadable becomes a stated refusal.
  const text = readStoreText(file);
  if (text === null) return { file, decisions: [], unreadable: 0 };
  const { records, unreadable } = parseFencedBlocks(text);
  return { file, decisions: records.map(readDecision), unreadable };
}

module.exports = {
  DECISION_TYPES,
  SUBJECT_KINDS,
  DECISION_KEYS,
  DECISIONS_BASENAME,
  decisionsPathFor,
  parseSubject,
  itemSubjectId,
  buildDecisionRecord,
  appendDecision,
  readDecision,
  readDecisions,
};
