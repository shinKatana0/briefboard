'use strict';

/**
 * The external item contract (Track B, B-01) and the store behind it.
 *
 * An item is information from a producer outside briefboard. It is NOT a task:
 * accepting one creates no task and moves no task's status, because a task is a
 * unit of work whose lifecycle only the orchestrator may move
 * (agents/PROTOCOL.md §Lifecycle). Keeping the two apart is what leaves room for
 * provenance to be carried at all.
 *
 * Three properties this file exists to hold, each of them a rule the review
 * record already lives by (server/parser.js, "the review record"):
 *
 *   - the trust class of an evidence entry is DERIVED from its type and is never
 *     read from the payload. There is no writable class field, so a `class` a
 *     producer plants lands in `foreign` — visible and inert;
 *   - an unknown schema VERSION is refused, naming what arrived and what is
 *     understood; an unknown FIELD inside a known version is preserved. Storage
 *     is append-only and keeps the payload verbatim, so a field this build
 *     cannot read cannot be lost by a write it was not part of;
 *   - the store is written under the backlog's own lock, never beside it.
 *
 * A third READING was added later (T-0509, readAttention below) and changes none
 * of the above: it interprets an envelope inside `context` only when a producer
 * declares one, on the read path alone, and the boundary refuses nothing new for
 * it.
 */

const fs = require('fs');
const path = require('path');

const {
  evidenceClass,
  EVIDENCE_KEYS,
  nowStamp,
  withFileLock,
  atomicWrite,
  FENCED_STORE_OPEN: FENCE_OPEN,
  FENCED_STORE_CLOSE: FENCE_CLOSE,
  readStoreText,
  parseFencedBlocks,
} = require('./parser');

const { itemSubjectId } = require('./decisions');

// The contract document is the source of truth for the version and the field
// names, and it is read rather than restated: a schema shipped in the tree that
// the boundary does not itself enforce is a description, not a contract.
const SCHEMA_FILE = path.join(__dirname, 'item-schema.v1.json');
const SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8'));

const SCHEMA_VERSION = SCHEMA.properties.schema_version.const;
// One entry today. The refusal message below reads this list, so a second
// version added to the schema documents itself in the error a producer sees.
const KNOWN_SCHEMA_VERSIONS = Object.freeze([SCHEMA_VERSION]);
const ITEM_KEYS = Object.freeze(Object.keys(SCHEMA.properties));
const REQUIRED_ITEM_KEYS = Object.freeze(SCHEMA.required.slice());

const ITEMS_BASENAME = 'items.md';

const ITEMS_PREAMBLE =
  '# Items\n\n' +
  '<!-- External items accepted through the item contract (server/item-schema.v1.json).\n' +
  '     Appended by POST /api/item and never rewritten, so a field written by a version\n' +
  '     that knows more than this one survives a read-write cycle unchanged.\n' +
  '     These are NOT tasks: nothing here has a lifecycle and nothing here moves one. -->\n';

/**
 * The item store sits beside the backlog rather than inside it, for the reason
 * above: items are not tasks, and a non-task block in doc/backlog.md would be a
 * second dialect in the one file every agent and every older briefboard parses.
 * `doc/backlog-archive.md` is the precedent — a sibling file, same format
 * family, written under the backlog's lock.
 */
function itemsPathFor(backlogPath) {
  return path.join(path.dirname(backlogPath), ITEMS_BASENAME);
}

/**
 * Every way this boundary can say no (Track B, B-02).
 *
 * A producer is a program, so a refusal owes it two different things: a sentence
 * naming what was wrong, for the person reading the log, and a code to branch
 * on, which is the half that has to stay stable across builds. B-08 documents
 * this set, and tests/item-refusal.test.js holds it closed — a code with no case
 * behind it is a rule that will later be assumed to mean something.
 *
 * Three codes where B-01 had one `invalid-item`, because a producer repairs the
 * three differently: add the field, fill it in, or send the right type. One code
 * for all three said only "400", which the status line already said.
 *
 * Deliberately not BOARD_EXITS names (server/boardstatus.js): that vocabulary is
 * the CLI's exit codes, and no CLI reads this route.
 */
const REFUSAL_REASONS = Object.freeze({
  // The bytes were not a JSON object at all: unparseable, truncated, in an
  // encoding `application/json` does not decode as, or valid JSON that is an
  // array or a scalar.
  MALFORMED_PAYLOAD: 'malformed-payload',
  // Past MAX_BODY_BYTES in server/server.js — the board's single body cap, which
  // this route inherits rather than doubling. Answered 413, not 400.
  TOO_LARGE: 'too-large',
  // No schema_version, or one this build does not know.
  UNKNOWN_SCHEMA_VERSION: 'unknown-schema-version',
  // A required field is absent.
  MISSING_FIELD: 'missing-field',
  // A required field is there and blank.
  EMPTY_FIELD: 'empty-field',
  // A field is there with a type the contract does not allow, `null` included.
  WRONG_TYPE: 'wrong-type',
});

function badItem(message, reason) {
  const e = new Error(message);
  e.httpStatus = 400;
  e.reason = reason;
  return e;
}

/**
 * The transport's own two refusals, given the same vocabulary as the contract's.
 *
 * readJsonBody() in server/server.js is shared by every route that takes a body
 * and answers a sentence with no code. On this route that would leave the two
 * commonest refusals — an unparseable body and one past the cap — as the only
 * ones a producer cannot branch on. Naming them changes nothing about either:
 * MAX_BODY_BYTES stays the one size limit this route knows, and this function
 * reads the error that limit produced rather than measuring anything itself.
 */
function itemBodyRefusal(err) {
  const message = err && err.message ? err.message : 'the request body could not be read';
  if (err && err.httpStatus === 413) {
    const tooLarge = badItem(message, REFUSAL_REASONS.TOO_LARGE);
    tooLarge.httpStatus = 413;
    return tooLarge;
  }
  return badItem(message, REFUSAL_REASONS.MALFORMED_PAYLOAD);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Structural equality (Track B, B-06 decision 2): two values are the same
 * CONTENT if they hold the same data, regardless of the order `JSON.stringify`
 * happened to emit an object's keys in. Arrays stay order-sensitive — a list of
 * evidence is a sequence, not a set — and objects are compared by key set and
 * value, which is what makes key order fall out of the comparison for free
 * rather than needing to be special-cased.
 *
 * Deliberately not `JSON.stringify(a) === JSON.stringify(b)`: that is exactly
 * the comparison the decision rules out, because it makes two payloads that
 * differ only in serialisation order read as different content.
 */
function deepEqualStructural(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqualStructural(v, b[i]));
  }
  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => Object.hasOwn(b, k) && deepEqualStructural(a[k], b[k]));
  }
  return false;
}

/** What a value IS, so a wrong-type sentence can say what arrived instead. */
function describeType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  return `a ${typeof value}`;
}

/**
 * A required string, refused three ways so the answer says which repair is
 * needed. `where` is the path to the field as a producer wrote it, so the
 * sentence names `evidence[2].ref` rather than `ref`.
 */
function requireNonEmptyString(container, key, where) {
  if (!Object.hasOwn(container, key) || container[key] === undefined) {
    throw badItem(`${where} is required and is missing`, REFUSAL_REASONS.MISSING_FIELD);
  }
  const value = container[key];
  if (typeof value !== 'string') {
    throw badItem(`${where} must be a string, not ${describeType(value)}`, REFUSAL_REASONS.WRONG_TYPE);
  }
  if (value.trim() === '') {
    throw badItem(`${where} is present but empty; it must be a non-empty string`, REFUSAL_REASONS.EMPTY_FIELD);
  }
}

/**
 * What cannot be stored is refused, and nothing beyond that is (B-02).
 *
 * The line this function holds: it refuses SHAPE, never CONTENT. A statement
 * full of script tags, a ref pointing at a task that does not exist, a path-
 * shaped producer name — all of those are storable, none is interpreted, and
 * refusing them would be the board asserting something about the producer's
 * world that it cannot know. What is refused is a payload this version could not
 * read back as the item it claims to be.
 *
 * The version is checked FIRST. A payload written against a version this build
 * does not know may disagree about every field below, so reporting a missing
 * `statement` before reporting the unknown version would name the wrong problem.
 */
function validateItem(payload) {
  if (!isPlainObject(payload)) {
    throw badItem(`an item must be a JSON object, not ${describeType(payload)}`, REFUSAL_REASONS.MALFORMED_PAYLOAD);
  }
  if (!Object.hasOwn(payload, 'schema_version')) {
    throw badItem(
      `schema_version is required; this build understands ${KNOWN_SCHEMA_VERSIONS.join(', ')}`,
      REFUSAL_REASONS.UNKNOWN_SCHEMA_VERSION
    );
  }
  // Including a version of the right value but the wrong type: `"1"` is not the
  // version 1, and answering wrong-type would send the producer to fix a field
  // when what it has to fix is which contract it writes against.
  if (!KNOWN_SCHEMA_VERSIONS.includes(payload.schema_version)) {
    throw badItem(
      `schema_version ${JSON.stringify(payload.schema_version)} is not understood by this build; ` +
        `it understands ${KNOWN_SCHEMA_VERSIONS.join(', ')}`,
      REFUSAL_REASONS.UNKNOWN_SCHEMA_VERSION
    );
  }
  for (const key of REQUIRED_ITEM_KEYS) {
    if (key === 'schema_version') continue;
    requireNonEmptyString(payload, key, key);
  }
  if (Object.hasOwn(payload, 'evidence')) {
    if (!Array.isArray(payload.evidence)) {
      throw badItem(
        `evidence must be an array, not ${describeType(payload.evidence)}`,
        REFUSAL_REASONS.WRONG_TYPE
      );
    }
    payload.evidence.forEach((entry, i) => {
      if (!isPlainObject(entry)) {
        throw badItem(`evidence[${i}] must be an object, not ${describeType(entry)}`, REFUSAL_REASONS.WRONG_TYPE);
      }
      // The type is NOT checked against the known set. An unrecognised type is
      // storable and reads as UNKNOWN (readEvidenceEntry below); refusing it
      // here would make the board's vocabulary a gate on the producer's, and
      // would contradict the class rule it is meant to serve. The same reason
      // covers `ref`: it is a claim about the producer's world, never resolved
      // here, so a reference to something that does not exist is data and not a
      // refusal — what would be refused is a reference that cannot be READ.
      for (const key of ['type', 'ref']) {
        requireNonEmptyString(entry, key, `evidence[${i}].${key}`);
      }
      if (Object.hasOwn(entry, 'at') && typeof entry.at !== 'string') {
        throw badItem(
          `evidence[${i}].at must be a string, not ${describeType(entry.at)}`,
          REFUSAL_REASONS.WRONG_TYPE
        );
      }
    });
  }
  if (Object.hasOwn(payload, 'context') && !isPlainObject(payload.context)) {
    throw badItem(
      `context must be a JSON object, not ${describeType(payload.context)}`,
      REFUSAL_REASONS.WRONG_TYPE
    );
  }
  return payload;
}

/**
 * One stored record: what the board observed (when it arrived) beside what the
 * producer said, verbatim and unmerged.
 *
 * Verbatim is the forward-compatibility promise implemented rather than
 * asserted — there is no code path that drops a key it does not recognise — and
 * unmerged is what keeps the two halves tellable apart, so no producer can
 * supply a `received` of its own by naming a field that way.
 *
 * Pretty-printed for the same reason a review row is: every line of the block
 * either starts with a brace or with indentation, and every value sits inside a
 * JSON string where JSON.stringify has already turned a newline into an escape.
 * So no statement, however it was typed, can produce a line that closes the
 * fence or opens a heading.
 */
function formatItemRecord(record) {
  return `${FENCE_OPEN}\n${JSON.stringify(record, null, 2)}\n${FENCE_CLOSE}`;
}

/**
 * The fenced `{received, item}` blocks in `text`, in file order — which is
 * accept order, because the store is only ever appended to under the lock.
 * Shared by `acceptItem()` (which needs the raw records to check for a
 * duplicate or a conflicting revision before writing) and `readItems()` (which
 * needs the same records to answer with). One scanner, so the two can never
 * disagree about what the file holds.
 *
 * The scan itself is `parseFencedBlocks()` in server/parser.js, shared with
 * server/decisions.js's `readDecisions()` (T-0505) — the two loops this
 * replaced were identical and carried the same defect: a block truncated
 * mid-write could swallow a later, valid block whole. See that function's own
 * comment for the fix.
 *
 * `unreadable` counts the fenced blocks this version could not parse — a
 * truncated block, a hand-edit that broke the JSON. A count and not a silent
 * skip, by the rule every reader in this project follows: a read that quietly
 * returns less looks exactly like a read that returned everything.
 */
function parseFencedRecords(text) {
  return parseFencedBlocks(text);
}

/**
 * Identity is the pair `(producer, item_id)` (Track B, B-06 decision 1) —
 * never `item_id` alone, because the id is the producer's own and there is no
 * catalogue behind `producer` to make one collision more meaningful than
 * another.
 */
function samePair(item, other) {
  return isPlainObject(other) && other.producer === item.producer && other.item_id === item.item_id;
}

/**
 * The earliest stored revision of `item`'s pair whose content is identical to
 * it, or `null` when there is none. "Earliest" is what makes a redelivery that
 * matches an old, superseded revision answer with THAT revision's `received`
 * rather than with the current one's — the stale-delivery case the refinement
 * calls "a duplicate of an old revision, not a stale update".
 */
function findMatchingRevision(records, item) {
  for (const record of records) {
    if (samePair(item, record.item) && deepEqualStructural(record.item, item)) return record;
  }
  return null;
}

/**
 * Validate, then either answer a duplicate or append a revision (Track B,
 * B-06). Returns what the boundary answers with.
 *
 * The lock is the backlog's, taken through withFileLock() on the backlog path —
 * the very mutex updateBacklog() holds, not a second scheme beside it, so an
 * item write and a task write can never interleave. `archiveClosedTasks()` takes
 * it the same way for the same reason. updateBacklog() itself is deliberately
 * NOT used: it rewrites doc/backlog.md, and accepting an item must leave that
 * file byte-identical.
 *
 * The duplicate check reads the store the accept path already reads, under the
 * lock it already takes — no new cost class, per the refinement's measurement.
 * Decision 2 (identical redelivery, write nothing) and decision 3 (same pair,
 * different content, append a new revision) are both decided here, inside the
 * one critical section, so a second delivery racing the first can never see a
 * half-written answer.
 */
function acceptItem(backlogPath, payload) {
  const item = validateItem(payload);
  const itemsPath = itemsPathFor(backlogPath);
  const received = nowStamp();
  let outcome;
  withFileLock(backlogPath, () => {
    let text = '';
    try {
      text = fs.readFileSync(itemsPath, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const { records } = parseFencedRecords(text);
    const duplicateOf = findMatchingRevision(records, item);
    if (duplicateOf) {
      // Decision 2: identical content, same pair — write nothing, and name the
      // delivery this one is a repeat of.
      outcome = answerFor(item, duplicateOf.received, true);
      return;
    }
    // Either a pair never seen before, or the same pair with different content
    // (decision 3): both are appended, never rewriting what is already there.
    const head = (text.trim() ? text : ITEMS_PREAMBLE).replace(/\s+$/, '');
    atomicWrite(itemsPath, `${head}\n\n${formatItemRecord({ received, item })}\n`);
    outcome = answerFor(item, received, false);
  });
  return outcome;
}

/** What acceptItem() answers with, for either a fresh write or a duplicate. */
function answerFor(item, received, duplicate) {
  return {
    ok: true,
    // A producer retrying after an ambiguous failure needs to be told which
    // delivery it is looking at — this is that field (Track B, B-06 decision 2).
    duplicate,
    schema_version: item.schema_version,
    producer: item.producer,
    item_id: item.item_id,
    received,
    // Echoed so the derivation is observable at the boundary itself, and so a
    // producer that sent a `class` of its own can see what the board actually
    // read. Derived here every time, never carried.
    evidence: (item.evidence || []).map((e) => ({ type: e.type, class: evidenceClass(e.type) })),
  };
}

/**
 * The attention envelope: a PRESENTATION CONVENTION on the read path, and not a
 * part of the contract (T-0509).
 *
 * Nothing below is validated, required or refused. `server/item-schema.v1.json`
 * is unchanged, `validateItem()` has no branch for any of this, and an item
 * carrying none of it is accepted exactly as it was before. What is here is a
 * READING, beside the two readings already in this file — the evidence class and
 * `current`.
 *
 * It lives inside `context` and is read ONLY when the producer says so with
 * `kind: "attention-item"`. That declaration is the whole mechanism: `context`
 * stays free-form and uninterpreted for everybody else, so a producer already
 * using one of these key names for a meaning of its own is unaffected. A new
 * top-level field would have been the other way to spell this, and it would have
 * been a second, incompatible spelling of a convention already in production.
 */
const ATTENTION_KIND = 'attention-item';

// The keys this build reads out of a declared envelope. Exported because
// tests/item-neutrality.test.js subtracts them from a fixture's DOMAIN
// vocabulary: a key briefboard reads by convention is the board's word for the
// duration of that reading, and the check would otherwise report the convention
// itself as a leak.
const ATTENTION_CONTEXT_KEYS = Object.freeze([
  'kind',
  'source_label',
  'category',
  'why',
  'what_changed',
  'recommendation',
  'confidence',
  'uncertainty',
  'limitations',
  'responses',
]);

/**
 * The group a category belongs to — DERIVED, exactly as an evidence entry's
 * class is (EVIDENCE_CLASSES in server/parser.js). There is no writable group
 * field, so a `group` a producer plants stays in `context` where it is visible
 * and inert, and this is the only table anywhere that maps one to the other.
 *
 * Hyphens, because that is the spelling in use. `worth_reviewing` is not a
 * second accepted form: it reads as UNCATEGORISED, visibly, rather than being
 * folded into a group the producer did not name.
 */
const ATTENTION_GROUPS = Object.freeze({
  'needs-decision': 'NEEDS_DECISION',
  'worth-reviewing': 'WORTH_REVIEWING',
  informational: 'INFORMATIONAL',
  suppressed: 'SUPPRESSED',
});

// It fails closed to UNCATEGORISED and never to NEEDS_DECISION: a board that
// manufactured urgency out of a word it had never heard of would be asserting
// something no producer said.
const UNCATEGORISED_ATTENTION = 'UNCATEGORISED';

function attentionGroup(category) {
  if (typeof category !== 'string') return UNCATEGORISED_ATTENTION;
  return Object.hasOwn(ATTENTION_GROUPS, category) ? ATTENTION_GROUPS[category] : UNCATEGORISED_ATTENTION;
}

// readDecision()'s rule, applied to the envelope: a value that fails its type
// check reads as ABSENT rather than as itself, so `null` — which the wire really
// carries — draws nothing instead of drawing an empty line.
function attentionText(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * The entries of a list a producer really sent — the same rule as
 * attentionText() above, applied per entry: a value that fails its type check
 * reads as ABSENT rather than as itself.
 *
 * A STRING WITH NOTHING IN IT FAILS IT TOO (T-0551). `typeof entry === 'string'`
 * let `''` through, and the board then said the producer had said one thing: an
 * empty bullet in the detail, and `1 uncertainty` on the card. Both surfaces
 * read this one list, which is why the emptiness is decided here and not in the
 * drawing — a filter in the list renderer would have removed the bullet and left
 * the count.
 *
 * Emptiness is judged on the TRIMMED value while the entry is kept VERBATIM,
 * because requireNonEmptyString() already draws that line at the boundary and
 * because a bullet holding three spaces is as blank on screen as one holding
 * none.
 *
 * Nothing is deleted by this. readAttention() is a reading, not a move: the
 * `''` is still in `item.context` and in `item.raw` exactly as it arrived.
 */
function attentionList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((entry) => typeof entry === 'string' && entry.trim() !== '');
}

/**
 * A producer's self-report, carried VERBATIM and never converted. A string stays
 * that string; a number becomes its own decimal string and is not scaled,
 * bucketed, coloured or ordered anywhere. Turning a self-report into a graded
 * scale would be the board asserting a calibration nobody has.
 */
function attentionVerbatim(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * The envelope as this build reads it, present on every record whether or not
 * one was declared — one shape, so a client never has to test for absence before
 * reading. `declared` is what keeps absence absent: an item that declared no
 * envelope must not be drawn as one that declared an empty one.
 *
 * `change` reads `what_changed`. The key on the wire is the producer's; the
 * field name here is briefboard's, and the mapping exists only in this function.
 * `uncertainty` and `limitations` stay two lists: a producer sends them
 * separately, and merging them would lose which is which.
 *
 * Nothing is taken OUT of `context` — the keys stay in `item.context` and in
 * `item.raw` exactly as they arrived. This object is a reading, not a move.
 */
function readAttention(context) {
  const declared = isPlainObject(context) && context.kind === ATTENTION_KIND;
  const envelope = declared ? context : {};
  return {
    declared,
    // What a producer calls itself for a person to read (T-0515). It is
    // generic metadata and never a renderer: briefboard has no catalogue of
    // producers, no per-producer configuration and no table of friendly names,
    // so a producer that sends no label reads as '' — and the surface then
    // shows the producer string VERBATIM rather than deriving a prettier one
    // from it. Deriving a name from `north-yard-relay` would be the board
    // inventing meaning it was not given, the same failure as inventing a
    // group.
    source_label: attentionText(envelope.source_label),
    category: attentionText(envelope.category),
    group: attentionGroup(envelope.category),
    why: attentionText(envelope.why),
    change: attentionText(envelope.what_changed),
    recommendation: attentionText(envelope.recommendation),
    confidence: attentionVerbatim(envelope.confidence),
    uncertainty: attentionList(envelope.uncertainty),
    limitations: attentionList(envelope.limitations),
    // Displayed, and it restricts nothing. The recordable types are the board's
    // own (DECISION_TYPES in server/decisions.js); a declaration says what the
    // producer will act on, which is information and not authority.
    responses: attentionList(envelope.responses),
  };
}

/**
 * The context keys the envelope reading did NOT consume — a producer's own
 * domain vocabulary, named so a surface can draw it exactly once (T-0518).
 *
 * The third sibling of the two readings this file already makes: `foreign`
 * names the top-level keys this build does not know, and `attention` is the
 * envelope as it was read. This one is the leftovers of that reading, and it
 * obeys the rule readAttention() states above — nothing is taken OUT of
 * `context`, the keys stay in `item.context` and in `item.raw` exactly as they
 * arrived, and this is computed fresh on every read and never stored.
 *
 * It is a list of NAMES and not a copy of the values, again the shape `foreign`
 * has, so a producer's nested block is never carried twice on one wire.
 *
 * It lives here rather than in the client because the key list is this file's
 * (ATTENTION_CONTEXT_KEYS). A second copy of it in ui/index.html would go stale
 * the next time the convention grows a key, and it would do so silently: the
 * new key would simply be drawn twice again. T-0515 added `source_label` to
 * that list, which is the proof that it grows.
 *
 * Only a DECLARED envelope subtracts anything. An item that declared none had
 * no envelope read out of it, so nothing was consumed and its context is
 * residual whole — subtracting there would hide a producer's own `category`,
 * which briefboard never read.
 */
function residualContextKeys(context, declared) {
  const keys = Object.keys(isPlainObject(context) ? context : {});
  return declared ? keys.filter((key) => !ATTENTION_CONTEXT_KEYS.includes(key)) : keys;
}

// `class` is derived from the type every time and is never taken from the data;
// a `class` key found in an entry lands in `foreign`, where it is visible and
// changes nothing. Same mechanism as readEvidence() in server/parser.js, and
// deliberately the same shape, so B-05 has one thing to present.
function readEvidenceEntry(raw) {
  const type = typeof raw.type === 'string' ? raw.type : '';
  return {
    type,
    ref: typeof raw.ref === 'string' ? raw.ref : '',
    at: typeof raw.at === 'string' ? raw.at : '',
    class: evidenceClass(type),
    foreign: Object.keys(raw).filter((k) => !EVIDENCE_KEYS.includes(k)),
  };
}

/**
 * One record as this version reads it. `raw` is the payload exactly as it was
 * stored: `foreign` names the keys this build does not know, and `raw` is where
 * their VALUES are still readable — which is the half a forward-compatibility
 * promise is worthless without.
 *
 * `current` is Track B, B-06 decision 3 and decision 4, DERIVED and never
 * stored: `true` for the latest revision of this record's `(producer,
 * item_id)` pair by file order — which is accept order, the only ordering fact
 * the board actually observed (decision 4) — and `false` for an earlier
 * revision, which stays readable rather than disappearing when a later one
 * supersedes it. No `superseded` field is ever written to the file; this is
 * computed fresh on every read, by `readItems()` below.
 */
function readItemRecord(record, current, subjectAmbiguous = false) {
  const item = isPlainObject(record.item) ? record.item : {};
  const evidence = Array.isArray(item.evidence) ? item.evidence : [];
  const attention = readAttention(item.context);
  return {
    received: typeof record.received === 'string' ? record.received : '',
    schema_version: item.schema_version,
    producer: typeof item.producer === 'string' ? item.producer : '',
    item_id: typeof item.item_id === 'string' ? item.item_id : '',
    statement: typeof item.statement === 'string' ? item.statement : '',
    context: isPlainObject(item.context) ? item.context : {},
    evidence: evidence.filter(isPlainObject).map(readEvidenceEntry),
    foreign: Object.keys(item).filter((k) => !ITEM_KEYS.includes(k)),
    raw: item,
    current,
    attention,
    // The leftovers of that reading — see residualContextKeys() above.
    context_residual: residualContextKeys(item.context, attention.declared),
    // What a decision about this item names it as. Derived here through
    // server/decisions.js's own function so no client can hold a second copy of
    // the spelling, and so a later change to it is a change in one place.
    subject_id: itemSubjectId(item),
    // The residual exposure of that spelling, recorded rather than hidden: the
    // bare id is weaker than identity, which is the PAIR (B-06 decision 1). A
    // decision cannot be attributed to one of two current items from different
    // producers sharing an id, so the read says so and the surface withholds the
    // control — a check that could not be made is a third answer, not a second
    // yes (T-0389).
    subject_ambiguous: subjectAmbiguous,
  };
}

/**
 * Every item in the store, in the order it was accepted (Track B, B-01,
 * extended by B-06's revision semantics).
 *
 * `unreadable` counts the fenced blocks this version could not parse — a
 * truncated block, a hand-edit that broke the JSON. A count and not a silent
 * skip, by the rule every reader in this project follows: a read that quietly
 * returns less looks exactly like a read that returned everything.
 *
 * The scanner (`parseFencedRecords`) is its own rather than
 * parseReviewRecords(): that one is bound to `### Review record N` headings
 * inside a task's description, and generalising it to serve a file with no
 * headings would put a task-shaped reader in the path of something that is
 * deliberately not a task.
 *
 * `current` is computed here, after every record is parsed: for each
 * `(producer, item_id)` pair, the LAST record in file order is the one marked
 * current, because the store is append-only and file order is accept order.
 * Nothing about this depends on `received`'s precision — even two records
 * sharing a timestamp are still correctly ordered by where they sit in the
 * file, which is decision 4's whole point: the board orders by what it
 * observed, never by a producer-claimed order it has no field to carry.
 */
function readItems(backlogPath) {
  const file = itemsPathFor(backlogPath);
  // Absent is empty; unreadable is a stated refusal, not a bare errno escaping
  // into whatever called this (T-0548). Both halves live in readStoreText(),
  // beside the scanner the two stores already share, so the ENOENT rule gate U2
  // rests on cannot drift between them.
  const text = readStoreText(file);
  if (text === null) return { file, items: [], unreadable: 0 };
  const { records, unreadable } = parseFencedRecords(text);
  // JSON-encoded rather than joined with a plain separator: a producer or
  // item_id that itself contains the separator would otherwise let two
  // different pairs collide onto the same key (["a b", "c"] vs ["a", "b c"]).
  const pairKey = (item) => JSON.stringify([item.producer, item.item_id]);
  // One forward pass to find each pair's LAST index (file order is accept
  // order), then one more to build the answer — O(n), and unambiguous even
  // when producer or item_id holds a value that looks like a separator.
  const latestIndexByPair = new Map();
  records.forEach((record, idx) => {
    const item = isPlainObject(record.item) ? record.item : {};
    latestIndexByPair.set(pairKey(item), idx);
  });
  // The same pass answers the ambiguity question, because it is a fact about the
  // whole store and not about any one record: an `item_id` carried by CURRENT
  // items of two different producers cannot be told apart by a decision, which
  // names the bare id (itemSubjectId). Producers are counted rather than
  // records, so two revisions of one pair — where exactly one is current — are
  // not ambiguous.
  const producersById = new Map();
  records.forEach((record, idx) => {
    const item = isPlainObject(record.item) ? record.item : {};
    if (latestIndexByPair.get(pairKey(item)) !== idx) return;
    const id = itemSubjectId(item);
    if (!id) return;
    if (!producersById.has(id)) producersById.set(id, new Set());
    producersById.get(id).add(item.producer);
  });
  const items = records.map((record, idx) => {
    const item = isPlainObject(record.item) ? record.item : {};
    const producers = producersById.get(itemSubjectId(item));
    return readItemRecord(record, latestIndexByPair.get(pairKey(item)) === idx, Boolean(producers) && producers.size > 1);
  });
  return { file, items, unreadable };
}

// Only what a caller outside this file uses: server.js takes acceptItem, and
// the suite takes the rest. The internals stay internal — a boundary six other
// work packages inherit should not hand out a wider surface than it has callers.
module.exports = {
  SCHEMA_FILE,
  SCHEMA_VERSION,
  KNOWN_SCHEMA_VERSIONS,
  REFUSAL_REASONS,
  ITEMS_BASENAME,
  ATTENTION_KIND,
  ATTENTION_CONTEXT_KEYS,
  ATTENTION_GROUPS,
  UNCATEGORISED_ATTENTION,
  attentionGroup,
  itemsPathFor,
  itemBodyRefusal,
  acceptItem,
  readItems,
};
