'use strict';

// The shipped producer contract (Track B, B-08, T-0492): doc/producer-contract.md
// is the document a stranger, with no access to server/ or tools/, writes a
// producer against. What is asserted here is that the document is CHECKED
// against the tree rather than merely believed — the same mechanism
// tests/docs.test.js already uses for the rest of the shipped documentation,
// applied to the one document this card adds.
//
// Nothing about a worked example is hand-copied into this file: both are
// EXTRACTED from the shipped document's own fenced JSON blocks and submitted
// through the real POST /api/item route, with tests/fixtures/item-producer.mjs
// as the submitting code — the same fixture B-01 wrote to import nothing from
// server/, tools/ or tests/helpers/. Editing the document is what re-runs this
// test; a hand-typed second copy could drift from it silently and this file
// would never notice.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { DEFAULT_FETCH_TIMEOUT_MS } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');

const {
  SCHEMA_FILE,
  SCHEMA_VERSION,
  REFUSAL_REASONS,
  ATTENTION_CONTEXT_KEYS,
  ATTENTION_GROUPS,
  UNCATEGORISED_ATTENTION,
  attentionGroup,
  itemBodyRefusal,
  acceptItem,
  readItems,
} = require('../server/items.js');
const { EVIDENCE_CLASSES, UNKNOWN_EVIDENCE_CLASS, STORE_READ_REASONS } = require('../server/parser.js');

const ROOT = path.join(__dirname, '..');
const DOC_PATH = path.join(ROOT, 'doc', 'producer-contract.md');
const PRODUCER = path.join(__dirname, 'fixtures', 'item-producer.mjs');
const SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8'));

// Normalised on read, the same way server/csp.js's hashSource() normalises
// ui/index.html before hashing it: this repository checks out with
// core.autocrlf, so a tracked LF becomes a working-tree CRLF on Windows, and a
// pattern written against "\n" straight after a fence matches nothing against
// the checked-out bytes. What is on the wire (and in the git object) is LF;
// what a Windows working tree hands back is CRLF, and every regex below reads
// the normalised text so it cannot tell the two apart.
const DOC = fs.readFileSync(DOC_PATH, 'utf8').replace(/\r\n?/g, '\n');

// A heading and everything under it, up to the next heading of the same level
// or higher — the same slicing tests/docs.test.js uses, so a table nested under
// a subheading is not accidentally read as belonging to its parent section.
function section(text, headingRegex) {
  const start = text.search(headingRegex);
  assert.notStrictEqual(start, -1, `doc/producer-contract.md must have a section matching ${headingRegex}`);
  const level = /^#+/.exec(text.slice(start))[0].length;
  const rest = text.slice(start);
  const afterHeading = rest.indexOf('\n');
  const end = rest.slice(afterHeading).search(new RegExp(`\\n#{1,${level}} `));
  return end === -1 ? rest : rest.slice(0, afterHeading + end);
}

// -----------------------------------------------------------------------
// Fields: every property the schema itself declares, checked against the
// document's own field tables — never the other way around, because the
// schema file is what server/items.js actually reads to enforce field names
// (see server/items.js's own header comment).
// -----------------------------------------------------------------------

function parseFieldTable(text) {
  const rows = new Map();
  for (const m of text.matchAll(/^\|\s*`([a-zA-Z_]+)`\s*\|\s*([^|]+?)\s*\|\s*(yes|no)\s*\|/gm)) {
    rows.set(m[1], { type: m[2].trim(), required: m[3] === 'yes' });
  }
  return rows;
}

function expectedType(propSchema) {
  if (Object.hasOwn(propSchema, 'const')) return typeof propSchema.const;
  return propSchema.type;
}

describe('the document describes every top-level field, its type and whether it is required (T-0492)', () => {
  const table = parseFieldTable(section(DOC, /^### Top-level fields/m));

  it('the document\'s table is non-empty and was actually parsed', () => {
    assert.ok(table.size >= 4, `only ${table.size} field(s) were parsed out of the document's own table`);
  });

  for (const [key, propSchema] of Object.entries(SCHEMA.properties)) {
    it(`\`${key}\`: documented with the schema's own type and required flag`, () => {
      const row = table.get(key);
      assert.ok(row, `${key} is a field of server/item-schema.v1.json that the document's table never lists`);
      assert.strictEqual(
        row.required,
        SCHEMA.required.includes(key),
        `${key}: the document says required=${row.required}, the schema says required=${SCHEMA.required.includes(key)}`
      );
      assert.ok(
        row.type.includes(expectedType(propSchema)),
        `${key}: the document's type column ("${row.type}") does not name the schema's type ("${expectedType(propSchema)}")`
      );
    });
  }

  it('the document names no top-level field the schema does not declare', () => {
    for (const key of table.keys()) {
      assert.ok(Object.hasOwn(SCHEMA.properties, key), `the document documents \`${key}\`, which is not in the schema`);
    }
  });
});

describe('the document describes every evidence entry field (T-0492)', () => {
  const table = parseFieldTable(section(DOC, /^### Evidence entry fields/m));
  const evidenceSchema = SCHEMA.$defs.evidence;

  for (const [key, propSchema] of Object.entries(evidenceSchema.properties)) {
    it(`evidence \`${key}\`: documented with the schema's own type and required flag`, () => {
      const row = table.get(key);
      assert.ok(row, `evidence.${key} is a field of the schema's evidence $def that the document never lists`);
      assert.strictEqual(row.required, (evidenceSchema.required || []).includes(key));
      assert.ok(row.type.includes(expectedType(propSchema)));
    });
  }

  it('the document names no evidence field the schema does not declare', () => {
    for (const key of table.keys()) {
      assert.ok(Object.hasOwn(evidenceSchema.properties, key), `the document documents evidence.\`${key}\`, absent from the schema`);
    }
  });
});

// -----------------------------------------------------------------------
// Evidence types and trust classes, both directions (T-0492 decision 3,
// following B-02's own closure test in tests/item-refusal.test.js).
// -----------------------------------------------------------------------

describe('the evidence-type table matches EVIDENCE_CLASSES in both directions (T-0492)', () => {
  const table = new Map(
    [...section(DOC, /^## Evidence types and trust classes/m).matchAll(/^\|\s*`([a-z-]+)`\s*\|\s*([A-Z_]+)\s*\|/gm)].map(
      (m) => [m[1], m[2]]
    )
  );

  it('the table is non-empty and was actually parsed', () => {
    assert.ok(table.size >= 4, `only ${table.size} evidence type(s) were parsed out of the document`);
  });

  for (const [type, cls] of Object.entries(EVIDENCE_CLASSES)) {
    it(`\`${type}\` is documented as ${cls}`, () => {
      assert.strictEqual(table.get(type), cls, `the document says \`${type}\` -> ${table.get(type)}; the code says ${cls}`);
    });
  }

  it('the document names no evidence type the code does not carry', () => {
    for (const type of table.keys()) {
      assert.ok(Object.hasOwn(EVIDENCE_CLASSES, type), `the document documents \`${type}\`, which EVIDENCE_CLASSES does not have`);
    }
  });

  it('names UNKNOWN as the class for a type this build does not recognise', () => {
    assert.match(DOC, new RegExp(UNKNOWN_EVIDENCE_CLASS));
  });
});

// -----------------------------------------------------------------------
// Refusal reasons, both directions, with their HTTP status DERIVED by
// actually triggering each one — never hand-typed alongside the code, the
// same way tests/item-refusal.test.js holds REFUSAL_REASONS closed.
// -----------------------------------------------------------------------

function actualStatusByReason() {
  const DUMMY_BACKLOG = path.join(ROOT, 'doc', 'backlog.md'); // never reached: every case throws before any fs access
  const trigger = (payload) => {
    try {
      acceptItem(DUMMY_BACKLOG, payload);
    } catch (e) {
      return e.httpStatus;
    }
    throw new Error('a payload meant to be refused was accepted');
  };
  const map = new Map();
  map.set(REFUSAL_REASONS.MALFORMED_PAYLOAD, trigger(null));
  map.set(REFUSAL_REASONS.UNKNOWN_SCHEMA_VERSION, trigger({}));
  map.set(REFUSAL_REASONS.MISSING_FIELD, trigger({ schema_version: SCHEMA_VERSION }));
  map.set(
    REFUSAL_REASONS.EMPTY_FIELD,
    trigger({ schema_version: SCHEMA_VERSION, producer: '', item_id: 'x', statement: 'y' })
  );
  map.set(
    REFUSAL_REASONS.WRONG_TYPE,
    trigger({ schema_version: SCHEMA_VERSION, producer: 1, item_id: 'x', statement: 'y' })
  );
  map.set(REFUSAL_REASONS.TOO_LARGE, itemBodyRefusal(Object.assign(new Error('too large'), { httpStatus: 413 })).httpStatus);
  return map;
}

describe('the refusal table matches REFUSAL_REASONS in both directions, with its real HTTP status (T-0492)', () => {
  const table = new Map(
    [...section(DOC, /^## Refusal reasons/m).matchAll(/^\|\s*`([a-z-]+)`\s*\|\s*(\d{3})\s*\|/gm)].map((m) => [
      m[1],
      Number(m[2]),
    ])
  );
  const actual = actualStatusByReason();

  it('the table is non-empty and was actually parsed', () => {
    assert.strictEqual(table.size, Object.keys(REFUSAL_REASONS).length);
  });

  for (const [name, reason] of Object.entries(REFUSAL_REASONS)) {
    it(`\`${reason}\` (${name}) is documented with its real HTTP status`, () => {
      assert.ok(table.has(reason), `the document never lists \`${reason}\``);
      assert.strictEqual(
        table.get(reason),
        actual.get(reason),
        `the document says \`${reason}\` -> ${table.get(reason)}; triggering it for real answers ${actual.get(reason)}`
      );
    });
  }

  it('the document names no refusal reason the code does not declare', () => {
    for (const reason of table.keys()) {
      assert.ok(Object.values(REFUSAL_REASONS).includes(reason), `the document documents \`${reason}\`, absent from REFUSAL_REASONS`);
    }
  });

  it('the too-large refusal is documented as closing the connection', () => {
    assert.match(section(DOC, /^## Refusal reasons/m), /Connection:\s*close/);
  });
});

// -----------------------------------------------------------------------
// Worked examples: EXTRACTED from the document, submitted through the real
// HTTP boundary by the standard producer fixture, and accepted. Any fenced
// JSON block that looks like a complete item (carries all four required
// fields) is treated as a worked example — a response-envelope example lacks
// `statement`, and a refusal example lacks `schema_version`/`producer`, so
// neither is mistaken for one.
// -----------------------------------------------------------------------

function extractWorkedExamples(text) {
  const examples = [];
  for (const m of text.matchAll(/```json\n([\s\S]*?)```/g)) {
    let parsed;
    try {
      parsed = JSON.parse(m[1]);
    } catch {
      continue;
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      ['schema_version', 'producer', 'item_id', 'statement'].every((k) => Object.hasOwn(parsed, k))
    ) {
      examples.push(parsed);
    }
  }
  return examples;
}

describe('the worked examples are extracted from the document and accepted through the real boundary (T-0492)', () => {
  let root;
  let server;
  let backlog;
  const BACKLOG_FIXTURE = '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

  before(async () => {
    root = tempDir('briefboard-producer-contract-');
    fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
    backlog = path.join(root, 'doc', 'backlog.md');
    fs.writeFileSync(backlog, BACKLOG_FIXTURE);
    server = await startBoard(root);
  });

  after(async () => {
    if (server) await server.stop();
    if (root) removeOrReport(root);
  });

  const examples = extractWorkedExamples(DOC);

  it('the document carries exactly three worked examples — one per B-03 fixture shape, and the attention envelope', () => {
    assert.strictEqual(examples.length, 3, `found ${examples.length} worked example(s) in doc/producer-contract.md`);
  });

  it('the examples are structurally different from one another, not two copies of one shape', () => {
    const [a, b] = examples;
    assert.notStrictEqual(a.producer, b.producer);
    assert.notStrictEqual(JSON.stringify(Object.keys(a.context || {}).sort()), JSON.stringify(Object.keys(b.context || {}).sort()));
  });

  for (const [i, example] of extractWorkedExamples(DOC).entries()) {
    it(`worked example ${i + 1} (producer ${JSON.stringify(example.producer)}) is accepted as written`, async () => {
      const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);
      const { status, body } = await submitItem(server.baseUrl, example, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
      assert.strictEqual(status, 201, JSON.stringify(body));
      assert.strictEqual(body.ok, true);
      assert.strictEqual(body.producer, example.producer);
      assert.strictEqual(body.item_id, example.item_id);
    });
  }

  it('every evidence type used by a worked example is documented, and its class matches', () => {
    for (const example of examples) {
      for (const entry of example.evidence || []) {
        const expected = Object.hasOwn(EVIDENCE_CLASSES, entry.type) ? EVIDENCE_CLASSES[entry.type] : UNKNOWN_EVIDENCE_CLASS;
        assert.notStrictEqual(expected, UNKNOWN_EVIDENCE_CLASS, `worked example uses undocumented evidence type ${entry.type}`);
      }
    }
  });
});

// -----------------------------------------------------------------------
// The attention envelope (T-0509): documented as the presentation convention
// it is, with both its tables read out of the code rather than believed.
// -----------------------------------------------------------------------

describe('the document describes the attention envelope as a convention, not a validation (T-0509)', () => {
  const ENVELOPE = section(DOC, /^## The attention envelope/m);

  it('says plainly that it is a presentation convention and that the boundary performs none of it', () => {
    assert.match(ENVELOPE, /presentation convention/i);
    assert.match(ENVELOPE, /not a validation/i);
  });

  for (const [rule, pattern] of [
    ['optional, and changes no requirement', /optional and changes no requirement/i],
    ['read only when the envelope is declared', /read only when `context\.kind` is `"attention-item"`/i],
    ['validated, refused or required nowhere', /nothing in it is validated, refused, or required/i],
    ['the group is derived and never read from the payload', /DERIVED from the category by BriefBoard and is never read from\s*\n?the payload/i],
    ['confidence is never converted', /`confidence` is carried verbatim.*never\s*\n?converted/is],
    ['a declared responses list grants no authority', /grants\s*\n?no authority/i],
    // T-0515. The promise is what a producer needs to read before deciding
    // whether to send the key, so the document has to make it rather than
    // leave it to be inferred from the table.
    ['a source label is optional and additive', /`source_label`[\s\S]*?optional and additive/i],
    ['an omitted label leaves the producer string verbatim', /`producer` string shown verbatim/i],
    ['no catalogue, configuration or table of friendly names', /no producer catalogue, no\s*\n?\s*per-producer configuration and no table of friendly names/i],
    ['a decision names the item by its bare id', /names it as `item:<item_id>`/],
  ]) {
    it(`states the rule: ${rule}`, () => {
      assert.match(ENVELOPE, pattern);
    });
  }

  it('its key table lists exactly the keys the read path knows', () => {
    const documented = [...section(DOC, /^### Envelope keys/m).matchAll(/^\|\s*`([a-z_]+)`\s*\|/gm)].map((m) => m[1]);
    assert.deepStrictEqual(
      documented,
      [...ATTENTION_CONTEXT_KEYS],
      'the documented envelope keys are not the ones server/items.js reads'
    );
  });

  it('its category table is the derivation table itself, group for group', () => {
    const documented = [...section(DOC, /^### Categories and groups/m).matchAll(/^\|\s*`([a-z-]+)`\s*\|\s*([A-Z_]+)\s*\|/gm)];
    assert.deepStrictEqual(
      documented.map((m) => [m[1], m[2]]),
      Object.entries(ATTENTION_GROUPS),
      "the document's category table disagrees with attentionGroup()'s"
    );
    for (const [category, group] of documented.map((m) => [m[1], m[2]])) {
      assert.strictEqual(attentionGroup(category), group);
    }
  });

  it('says what an unrecognised category does, and that the underscore spelling is not a second form', () => {
    assert.match(ENVELOPE, /`worth_reviewing` is not a second accepted form/);
    assert.match(ENVELOPE, /UNCATEGORISED/);
    assert.strictEqual(attentionGroup('worth_reviewing'), UNCATEGORISED_ATTENTION);
  });

  it('the worked example carrying an envelope is accepted, and reads back with the group its category derives', () => {
    // The example is the one parsed out of the shipped document, never a copy of
    // it: editing the document is what re-runs this.
    const example = extractWorkedExamples(DOC).find((e) => e.context && e.context.kind === 'attention-item');
    assert.ok(example, 'the document carries no worked example with an attention envelope');
    const root = tempDir('briefboard-producer-contract-envelope-');
    try {
      fs.mkdirSync(path.join(root, 'doc'), { recursive: true });
      const backlog = path.join(root, 'doc', 'backlog.md');
      fs.writeFileSync(backlog, '# Backlog\n\n## T-0001 · Major · a task\n\n- type: feature\n- status: ready\n\n');
      acceptItem(backlog, example);
      const [stored] = readItems(backlog).items;
      assert.strictEqual(stored.attention.declared, true);
      assert.strictEqual(stored.attention.group, attentionGroup(example.context.category));
      assert.notStrictEqual(stored.attention.group, UNCATEGORISED_ATTENTION, 'the example uses a category the document does not list');
      // Carried verbatim: the producer's own key beside the envelope survives.
      assert.strictEqual(JSON.stringify(stored.raw.context), JSON.stringify(example.context));
    } finally {
      removeOrReport(root);
    }
  });

  it("the example's source label is read back as the document says it is (T-0515)", () => {
    // Read out of the shipped document, submitted, and compared with what the
    // document itself printed — so a label the document promises and the read
    // path drops fails here rather than in a reader's board.
    const example = extractWorkedExamples(DOC).find((e) => e.context && e.context.kind === 'attention-item');
    assert.ok(example, 'the document carries no worked example with an attention envelope');
    assert.strictEqual(typeof example.context.source_label, 'string', 'the envelope example carries no source label');
    assert.notStrictEqual(example.context.source_label, example.producer, 'the example label is the producer string itself');
    const root = tempDir('briefboard-producer-contract-label-');
    try {
      fs.mkdirSync(path.join(root, 'doc'), { recursive: true });
      const backlog = path.join(root, 'doc', 'backlog.md');
      fs.writeFileSync(backlog, '# Backlog\n\n## T-0001 · Major · a task\n\n- type: feature\n- status: ready\n\n');
      acceptItem(backlog, example);
      // The same example with the label removed: still accepted, and read as a
      // source that named itself nothing — which is the compatibility promise
      // the section above states, checked rather than believed.
      const withoutLabel = JSON.parse(JSON.stringify(example));
      delete withoutLabel.context.source_label;
      withoutLabel.item_id = `${example.item_id}-unlabelled`;
      acceptItem(backlog, withoutLabel);
      const [labelled, unlabelled] = readItems(backlog).items;
      assert.strictEqual(labelled.attention.source_label, example.context.source_label);
      assert.strictEqual(unlabelled.attention.source_label, '');
      assert.strictEqual(unlabelled.attention.declared, true);
      assert.strictEqual(unlabelled.attention.group, labelled.attention.group);
      assert.strictEqual(unlabelled.producer, example.producer);
    } finally {
      removeOrReport(root);
    }
  });
});

// -----------------------------------------------------------------------
// Compatibility promise, each clause proved rather than only stated
// (T-0492 acceptance criterion 6).
// -----------------------------------------------------------------------

describe('compatibility promise: an unknown field inside a known version survives (T-0492)', () => {
  it('the build-shaped worked example\'s own undocumented field is preserved and readable back', () => {
    const [, buildExample] = extractWorkedExamples(DOC);
    const known = new Set(Object.keys(SCHEMA.properties));
    const unknownKeys = Object.keys(buildExample).filter((k) => !known.has(k));
    assert.ok(unknownKeys.length > 0, 'the second worked example carries no field outside the schema to prove this clause with');

    const root = tempDir('briefboard-producer-contract-compat-');
    try {
      fs.mkdirSync(path.join(root, 'doc'), { recursive: true });
      const backlog = path.join(root, 'doc', 'backlog.md');
      fs.writeFileSync(backlog, '# Backlog\n\n## T-0001 · Major · a task\n\n- type: feature\n- status: ready\n\n');
      acceptItem(backlog, buildExample);
      const { items, unreadable } = readItems(backlog);
      assert.strictEqual(unreadable, 0, 'the stored record could not be read back');
      const [stored] = items;
      for (const key of unknownKeys) {
        assert.ok(stored.foreign.includes(key), `${key} was not carried as a foreign field`);
        assert.deepStrictEqual(stored.raw[key], buildExample[key], `${key} was not preserved unchanged`);
      }
    } finally {
      removeOrReport(root);
    }
  });

  it('the document names this exact case as the compatibility promise\'s example', () => {
    const promise = section(DOC, /^## Compatibility promise/m);
    assert.match(promise, /unknown field.*(known|recognised).*(preserved|ignored)/is);
  });
});

describe('compatibility promise: an unknown schema_version is refused, not guessed (T-0492)', () => {
  let root;
  let server;

  before(async () => {
    root = tempDir('briefboard-producer-contract-unknown-version-');
    fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'doc', 'backlog.md'),
      '# Backlog\n\n## T-0001 · Major · a task\n\n- type: feature\n- status: ready\n\n'
    );
    server = await startBoard(root);
  });

  after(async () => {
    if (server) await server.stop();
    if (root) removeOrReport(root);
  });

  it('a version this build does not understand is refused, and the answer names every version it does', async () => {
    const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);
    const [example] = extractWorkedExamples(DOC);
    const { status, body } = await submitItem(
      server.baseUrl,
      { ...example, schema_version: SCHEMA_VERSION + 1 },
      { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS }
    );
    assert.strictEqual(status, 400, JSON.stringify(body));
    assert.strictEqual(body.reason, REFUSAL_REASONS.UNKNOWN_SCHEMA_VERSION);
    assert.match(body.error, new RegExp(`understands.*${SCHEMA_VERSION}`));
  });

  it('the document says what a producer should do about that refusal', () => {
    const promise = section(DOC, /^## Compatibility promise/m);
    assert.match(promise, /what to do when refused/i);
    assert.match(promise, /resubmit|hold the item/i);
  });
});

// -----------------------------------------------------------------------
// The document is in the shipped set, verified against the tarball npm
// actually builds — the same measurement tests/package-tarball.test.js makes
// for the rest of the allowlist, applied here to this one entry.
// -----------------------------------------------------------------------

describe('the document ships (T-0492)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  it('is named in package.json\'s files list', () => {
    assert.ok(pkg.files.includes('doc/producer-contract.md'), 'doc/producer-contract.md is not in package.json\'s "files"');
  });

  it('is actually packed by npm', () => {
    const res = spawnSync('npm pack --dry-run --json', {
      cwd: ROOT,
      encoding: 'utf8',
      shell: true,
      timeout: 120000,
    });
    assert.strictEqual(res.status, 0, `npm pack failed: ${res.stderr || res.error}`);
    const packed = require('./helpers/packed-files.js')(res.stdout, pkg);
    assert.ok(packed.includes('doc/producer-contract.md'), `npm pack did not include doc/producer-contract.md: ${packed.join(', ')}`);
  });
});

// -----------------------------------------------------------------------
// The three READMEs point at it (T-0492 decision 2 — English only, with the
// pointer in all three).
// -----------------------------------------------------------------------

describe('all three READMEs point at the contract (T-0492)', () => {
  for (const readme of ['README.md', 'doc/locales/README.ru.md', 'doc/locales/README.ja.md']) {
    it(`${readme} links to doc/producer-contract.md`, () => {
      const text = fs.readFileSync(path.join(ROOT, readme), 'utf8');
      const target = path.relative(path.dirname(readme), 'doc/producer-contract.md').split(path.sep).join('/');
      assert.ok(text.includes(`[doc/producer-contract.md](${target})`), readme);
    });
  }

  it('the contract document itself is English only, per the decision that reserves translation for the READMEs', () => {
    assert.ok(!fs.existsSync(path.join(ROOT, 'doc', 'producer-contract.ru.md')));
    assert.ok(!fs.existsSync(path.join(ROOT, 'doc', 'producer-contract.ja.md')));
  });
});

// -----------------------------------------------------------------------
// No third-party system, future product or roadmap is named anywhere in it
// (T-0492 acceptance criterion 9; the exact list Track B forbids, see
// doc/track/TRACK-B.md §5).
// -----------------------------------------------------------------------

describe('no third-party system, future product or roadmap is named (T-0492)', () => {
  const { PUBLIC_TREE, skipMaintainerData } = require('./helpers/public-tree.js');
  const list = path.join(ROOT, 'doc', 'track', 'producer-terms.json');
  if (PUBLIC_TREE) {
    it('does not ship the maintainer vocabulary', () => assert.equal(fs.existsSync(list), false));
    it('checks private roadmap terminology', { skip: skipMaintainerData('private vocabulary') }, () => {});
    return;
  }
  const FORBIDDEN = JSON.parse(fs.readFileSync(list, 'utf8'));
  assert.equal(FORBIDDEN.length, 11);
  for (const name of FORBIDDEN) {
    it(`does not name "${name}"`, () => {
      assert.doesNotMatch(DOC, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    });
  }
});

// -----------------------------------------------------------------------
// Reader-standard: the submitting code is the one fixture the track already
// holds to this standard (T-0492 decision 4 / criterion 4) — asserted again
// here so a change to the fixture that widened its imports would fail this
// card's own suite too, not only tests/item-api.test.js's.
// -----------------------------------------------------------------------

// -----------------------------------------------------------------------
// The READ side's own vocabulary (T-0548), held closed the same way the
// submission one is — and held APART from it, which is the whole reason it is a
// second set. A code that drifted into both would make one of the two tables a
// lie about what a caller can branch on.
// -----------------------------------------------------------------------

describe('the read-failure table matches STORE_READ_REASONS in both directions (T-0548)', () => {
  const table = new Map(
    [...section(DOC, /^### Read failure reasons/m).matchAll(/^\|\s*`([a-z-]+)`\s*\|\s*(\d{3})\s*\|/gm)].map((m) => [
      m[1],
      Number(m[2]),
    ])
  );

  it('the table is non-empty and was actually parsed', () => {
    assert.strictEqual(table.size, Object.keys(STORE_READ_REASONS).length);
  });

  it('declares codes that are stable strings, and freezes the set', () => {
    assert.ok(Object.isFrozen(STORE_READ_REASONS));
    for (const code of Object.values(STORE_READ_REASONS)) assert.match(code, /^[a-z]+(-[a-z]+)*$/);
  });

  for (const [name, reason] of Object.entries(STORE_READ_REASONS)) {
    it(`\`${reason}\` (${name}) is documented, as a 5xx`, () => {
      assert.ok(table.has(reason), `the document never lists \`${reason}\``);
      // A 5xx and not a 4xx, because nothing a caller sent caused it: the store
      // file is on the machine BriefBoard runs on and no producer can repair it.
      assert.ok(table.get(reason) >= 500, `\`${reason}\` is documented as ${table.get(reason)}`);
    });
  }

  it('the document names no read-failure reason the code does not declare', () => {
    for (const reason of table.keys()) {
      assert.ok(Object.values(STORE_READ_REASONS).includes(reason), `the document documents \`${reason}\`, absent from STORE_READ_REASONS`);
    }
  });

  it('and the two vocabularies share no code', () => {
    const submission = new Set(Object.values(REFUSAL_REASONS));
    for (const reason of Object.values(STORE_READ_REASONS)) {
      assert.ok(!submission.has(reason), `\`${reason}\` is in both the submission and the read vocabulary`);
    }
  });
});

describe('the code that submits the worked examples imports nothing from briefboard (T-0492)', () => {
  it('tests/fixtures/item-producer.mjs holds no piece of briefboard\'s module graph', () => {
    const source = fs.readFileSync(PRODUCER, 'utf8');
    for (const m of source.matchAll(/(?:^|[^\w.])(?:import|require)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      assert.ok(m[1].startsWith('node:'), `the producer fixture reaches for ${m[1]}`);
    }
  });
});
