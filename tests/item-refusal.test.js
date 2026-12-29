'use strict';

// The refusal surface of the external item contract (Track B, B-02, T-0486),
// without a server in the way: the HTTP half is tests/item-refusal-api.test.js.
//
// B-01 proved the boundary accepts what it should. What is asserted here is the
// other half — that every way a payload can be unreadable is refused with a code
// a producer can branch on and a sentence naming the field, that a refusal
// leaves the store byte-identical, and that the things which merely LOOK hostile
// (a script tag, a path, a reference to something that does not exist) are data
// and are stored verbatim rather than refused.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  SCHEMA_VERSION,
  REFUSAL_REASONS,
  itemsPathFor,
  itemBodyRefusal,
  acceptItem,
  readItems,
} = require('../server/items.js');
const { parseBacklog, EVIDENCE_CLASSES, UNKNOWN_EVIDENCE_CLASS } = require('../server/parser.js');
const { pathWithin } = require('../server/sessions.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

const roots = [];

function makeRoot(backlog = BACKLOG_FIXTURE) {
  const root = tempDir('briefboard-item-refusal-');
  roots.push(root);
  fs.mkdirSync(path.join(root, 'doc'), { recursive: true });
  const backlogPath = path.join(root, 'doc', 'backlog.md');
  fs.writeFileSync(backlogPath, backlog);
  return backlogPath;
}

afterEach(() => {
  while (roots.length) removeOrReport(roots.pop());
});

function validItem(over = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: 'nightly-checks',
    item_id: 'run-2026-08-28-0001',
    statement: 'the nightly check finished',
    evidence: [{ type: 'git', ref: 'a1b2c3d' }],
    context: { runner: 'somewhere else' },
    ...over,
  };
}

function without(key) {
  const item = validItem();
  delete item[key];
  return item;
}

function refusal(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
}

// The comparison the card asks for: the bytes of the store and of the backlog,
// before and after. Stronger than a status code, because it is the half that
// catches a validator which appends before it rejects.
function snapshot(backlogPath) {
  const store = itemsPathFor(backlogPath);
  return {
    store: fs.existsSync(store) ? fs.readFileSync(store) : null,
    backlog: fs.readFileSync(backlogPath),
  };
}

function assertNoTrace(backlogPath, before, what) {
  const after = snapshot(backlogPath);
  if (before.store === null) {
    assert.strictEqual(after.store, null, `${what} created doc/items.md`);
  } else {
    assert.ok(after.store !== null, `${what} removed doc/items.md`);
    assert.ok(before.store.equals(after.store), `${what} changed doc/items.md`);
  }
  assert.ok(before.backlog.equals(after.backlog), `${what} changed doc/backlog.md`);
}

/**
 * The population, as a table rather than as a spirit: every category the card
 * lists, each with the code it is refused under and something the sentence must
 * name. The table is also what holds the vocabulary closed — the last test in
 * the first describe asserts it covers every declared code.
 */
const REFUSALS = [
  // --- syntactically valid, but not an item at all -------------------------
  { what: 'a JSON array where an object belongs', reason: 'malformed-payload', says: /array/, item: () => [1, 2, 3] },
  { what: 'a bare string', reason: 'malformed-payload', says: /string/, item: () => 'an item, honest' },
  { what: 'null', reason: 'malformed-payload', says: /null/, item: () => null },
  { what: 'a number', reason: 'malformed-payload', says: /number/, item: () => 42 },

  // --- the version gate ----------------------------------------------------
  {
    what: 'no schema_version at all',
    reason: 'unknown-schema-version',
    says: /understands/,
    item: () => without('schema_version'),
  },
  {
    what: 'a version this build does not know',
    reason: 'unknown-schema-version',
    says: /99/,
    item: () => validItem({ schema_version: 99 }),
  },
  {
    // The right value in the wrong type is still the wrong contract, not a
    // wrong-type field: it names which document the payload was written against.
    what: 'the known version sent as a string',
    reason: 'unknown-schema-version',
    says: /"1"/,
    item: () => validItem({ schema_version: '1' }),
  },
  {
    what: 'a null version',
    reason: 'unknown-schema-version',
    says: /null/,
    item: () => validItem({ schema_version: null }),
  },

  // --- missing required fields --------------------------------------------
  { what: 'no producer', reason: 'missing-field', says: /producer/, item: () => without('producer') },
  { what: 'no item_id', reason: 'missing-field', says: /item_id/, item: () => without('item_id') },
  { what: 'no statement', reason: 'missing-field', says: /statement/, item: () => without('statement') },
  {
    what: 'an evidence entry with no type',
    reason: 'missing-field',
    says: /evidence\[0\]\.type/,
    item: () => validItem({ evidence: [{ ref: 'a1b2c3d' }] }),
  },
  {
    what: 'an evidence entry with no ref',
    reason: 'missing-field',
    says: /evidence\[1\]\.ref/,
    item: () => validItem({ evidence: [{ type: 'git', ref: 'a1b2c3d' }, { type: 'session' }] }),
  },

  // --- present and empty ---------------------------------------------------
  { what: 'an empty producer', reason: 'empty-field', says: /producer/, item: () => validItem({ producer: '' }) },
  {
    what: 'a statement of nothing but whitespace',
    reason: 'empty-field',
    says: /statement/,
    item: () => validItem({ statement: ' \t\n ' }),
  },
  {
    what: 'an evidence ref that is blank',
    reason: 'empty-field',
    says: /evidence\[0\]\.ref/,
    item: () => validItem({ evidence: [{ type: 'git', ref: '   ' }] }),
  },

  // --- valid syntax, wrong types ------------------------------------------
  { what: 'a numeric producer', reason: 'wrong-type', says: /producer.*number/, item: () => validItem({ producer: 7 }) },
  {
    what: 'a null in a required field',
    reason: 'wrong-type',
    says: /item_id.*null/,
    item: () => validItem({ item_id: null }),
  },
  {
    what: 'an array where a scalar belongs',
    reason: 'wrong-type',
    says: /statement.*array/,
    item: () => validItem({ statement: ['what', 'happened'] }),
  },
  {
    what: 'an object where a scalar belongs',
    reason: 'wrong-type',
    says: /producer.*object/,
    item: () => validItem({ producer: { name: 'nightly' } }),
  },
  {
    what: 'a boolean where a scalar belongs',
    reason: 'wrong-type',
    says: /item_id.*boolean/,
    item: () => validItem({ item_id: true }),
  },
  {
    what: 'a string where the evidence list belongs',
    reason: 'wrong-type',
    says: /evidence.*string/,
    item: () => validItem({ evidence: 'a1b2c3d' }),
  },
  {
    what: 'an object where the evidence list belongs',
    reason: 'wrong-type',
    says: /evidence.*object/,
    item: () => validItem({ evidence: { 0: { type: 'git', ref: 'a1b2c3d' } } }),
  },
  {
    what: 'an evidence entry that is a bare string',
    reason: 'wrong-type',
    says: /evidence\[0\].*string/,
    item: () => validItem({ evidence: ['a1b2c3d'] }),
  },
  {
    what: 'an evidence entry that is null',
    reason: 'wrong-type',
    says: /evidence\[0\].*null/,
    item: () => validItem({ evidence: [null] }),
  },
  {
    what: 'a numeric evidence type',
    reason: 'wrong-type',
    says: /evidence\[0\]\.type.*number/,
    item: () => validItem({ evidence: [{ type: 5, ref: 'a1b2c3d' }] }),
  },
  {
    what: 'an evidence ref that is a list',
    reason: 'wrong-type',
    says: /evidence\[0\]\.ref.*array/,
    item: () => validItem({ evidence: [{ type: 'git', ref: ['a1b2c3d'] }] }),
  },
  {
    what: 'an evidence `at` that is not a string',
    reason: 'wrong-type',
    says: /evidence\[0\]\.at.*number/,
    item: () => validItem({ evidence: [{ type: 'git', ref: 'a1b2c3d', at: 1756400000 }] }),
  },
  {
    what: 'a context that is a string',
    reason: 'wrong-type',
    says: /context.*string/,
    item: () => validItem({ context: 'somewhere else' }),
  },
  {
    what: 'a context that is a list',
    reason: 'wrong-type',
    says: /context.*array/,
    item: () => validItem({ context: ['somewhere else'] }),
  },
  {
    what: 'a context that is null',
    reason: 'wrong-type',
    says: /context.*null/,
    item: () => validItem({ context: null }),
  },
];

// The two the transport raises before an item exists at all. They are refusals
// of this boundary all the same, and a producer branches on them the same way.
const TRANSPORT_REFUSALS = [
  {
    what: 'a body that could not be parsed',
    reason: 'malformed-payload',
    status: 400,
    err: () => Object.assign(new Error('malformed JSON body'), { httpStatus: 400 }),
  },
  {
    what: 'a body that is not a JSON object',
    reason: 'malformed-payload',
    status: 400,
    err: () => Object.assign(new Error('body must be a JSON object'), { httpStatus: 400 }),
  },
  {
    what: 'a body past the board\'s cap',
    reason: 'too-large',
    status: 413,
    err: () => Object.assign(new Error('request body too large'), { httpStatus: 413 }),
  },
  {
    // A socket that died mid-body carries no status of its own. The client is
    // gone, so the sentence is the transport's; the code still has to be one of
    // the declared ones rather than absent.
    what: 'a request that broke off mid-body',
    reason: 'malformed-payload',
    status: 400,
    err: () => Object.assign(new Error('aborted'), { code: 'ECONNRESET' }),
  },
];

describe('the refusal vocabulary is closed and every code is reachable (T-0486)', () => {
  it('declares codes that are stable strings, and freezes the set', () => {
    assert.ok(Object.isFrozen(REFUSAL_REASONS));
    for (const code of Object.values(REFUSAL_REASONS)) {
      assert.match(code, /^[a-z]+(-[a-z]+)*$/, `${code} is not a stable, assertable code`);
    }
    assert.strictEqual(new Set(Object.values(REFUSAL_REASONS)).size, Object.keys(REFUSAL_REASONS).length);
  });

  // Both directions. A code with no case behind it is a rule that will later be
  // assumed to mean something; a case whose code is not declared is a refusal
  // B-08 cannot document.
  it('has a case behind every declared code, and declares every code a case uses', () => {
    const declared = [...new Set(Object.values(REFUSAL_REASONS))].sort();
    const covered = [...new Set([...REFUSALS, ...TRANSPORT_REFUSALS].map((c) => c.reason))].sort();
    assert.deepStrictEqual(covered, declared);
  });
});

describe('a malformed, wrongly typed or incomplete item is refused by name (T-0486)', () => {
  for (const c of REFUSALS) {
    it(`refuses ${c.what} as ${c.reason}, and leaves the store byte-identical`, () => {
      const backlog = makeRoot();
      // The refusal is measured against a store that already HOLDS something:
      // "the file was not created" is a weaker claim than "the file did not
      // change", and only the second one catches an append before a reject.
      acceptItem(backlog, validItem({ item_id: 'already-here' }));
      const before = snapshot(backlog);

      const e = refusal(() => acceptItem(backlog, c.item()));
      assert.ok(e, `${c.what} was accepted`);
      assert.strictEqual(e.reason, c.reason, `${c.what}: ${e.message}`);
      assert.strictEqual(e.httpStatus, 400);
      assert.match(e.message, c.says, `the sentence does not name what was wrong: ${e.message}`);

      assertNoTrace(backlog, before, c.what);
      const read = readItems(backlog);
      assert.strictEqual(read.unreadable, 0);
      assert.deepStrictEqual(
        read.items.map((i) => i.item_id),
        ['already-here'],
        `${c.what} left something readable behind`
      );
    });
  }

  it('names the version before the fields a foreign version spells differently', () => {
    const backlog = makeRoot();
    const e = refusal(() => acceptItem(backlog, { schema_version: 99, what_happened: 'renamed in v99' }));
    assert.strictEqual(e.reason, 'unknown-schema-version');
  });

  it('reports the first thing wrong rather than only the last', () => {
    const backlog = makeRoot();
    const item = validItem({ producer: '', item_id: 7 });
    delete item.statement;
    const e = refusal(() => acceptItem(backlog, item));
    assert.strictEqual(e.reason, 'empty-field', `producer is checked first: ${e.message}`);
    assert.match(e.message, /producer/);
  });
});

describe('the transport\'s refusals carry the same vocabulary (T-0486)', () => {
  for (const c of TRANSPORT_REFUSALS) {
    it(`names ${c.what} as ${c.reason} with status ${c.status}`, () => {
      const named = itemBodyRefusal(c.err());
      assert.strictEqual(named.reason, c.reason);
      assert.strictEqual(named.httpStatus, c.status);
      assert.ok(named.message.length > 0, 'a refusal with no sentence');
    });
  }

  it('keeps the transport\'s own sentence rather than inventing one', () => {
    assert.strictEqual(itemBodyRefusal(new Error('malformed JSON body')).message, 'malformed JSON body');
  });

  it('and still answers a sentence when the error carries none', () => {
    const named = itemBodyRefusal(null);
    assert.ok(named.message.length > 0);
    assert.strictEqual(named.reason, REFUSAL_REASONS.MALFORMED_PAYLOAD);
  });
});

describe('what merely looks hostile is data, and is stored verbatim (T-0486)', () => {
  // Accepted, not refused: these are strings, and the board neither renders nor
  // executes them here. B-05 asserts the rendering half.
  const HOSTILE = [
    '<script>alert(1)</script>',
    '"><img src=x onerror=alert(1)>',
    '</script><style>body{display:none}</style>',
    'javascript:alert(document.domain)',
    "a quote ' and a double \" and a `backtick` and ${notATemplate}",
    'ansi \u001b[31mred\u001b[0m and a NUL \u0000 in the middle',
    'already escaped: \\u003cscript\\u003e',
    'line one\nline two\r\nline three\ttabbed',
    '```\n## T-9999 · Blocker · not a task\n\n- status: done\n```\n### Review record 1\n',
  ];

  for (const [i, hostile] of HOSTILE.entries()) {
    it(`stores hostile string #${i} unchanged and reads it back byte-for-byte`, () => {
      const backlog = makeRoot();
      acceptItem(
        backlog,
        validItem({
          producer: hostile,
          item_id: hostile,
          statement: hostile,
          evidence: [{ type: 'report', ref: hostile, at: hostile }],
          context: { note: hostile },
        })
      );
      const read = readItems(backlog);
      assert.strictEqual(read.unreadable, 0, 'the hostile string broke the store');
      const [item] = read.items;
      assert.strictEqual(item.producer, hostile);
      assert.strictEqual(item.item_id, hostile);
      assert.strictEqual(item.statement, hostile);
      assert.strictEqual(item.evidence[0].ref, hostile);
      assert.strictEqual(item.raw.context.note, hostile);
    });
  }

  it('and a hostile item does not stop the next one being stored or read', () => {
    const backlog = makeRoot();
    for (const [i, hostile] of HOSTILE.entries()) acceptItem(backlog, validItem({ item_id: `h-${i}`, statement: hostile }));
    acceptItem(backlog, validItem({ item_id: 'after', statement: 'ordinary' }));

    const read = readItems(backlog);
    assert.strictEqual(read.unreadable, 0);
    assert.strictEqual(read.items.length, HOSTILE.length + 1);
    assert.strictEqual(read.items.at(-1).item_id, 'after');
    assert.strictEqual(parseBacklog(fs.readFileSync(backlog, 'utf8')).length, 1, 'a task appeared from a statement');
  });
});

// The fs functions the accept path can reach, split by which arguments of each
// are paths: recording the second argument of writeFileSync would record the
// item's own text as if it were a path, and the assertions below would then be
// about the payload rather than about the filesystem.
const ONE_PATH = [
  'accessSync',
  'appendFileSync',
  'existsSync',
  'lstatSync',
  'mkdirSync',
  'openSync',
  'readFileSync',
  'readdirSync',
  'realpathSync',
  'rmSync',
  'rmdirSync',
  'statSync',
  'truncateSync',
  'unlinkSync',
  'utimesSync',
  'writeFileSync',
];
const TWO_PATHS = ['copyFileSync', 'linkSync', 'renameSync', 'symlinkSync'];

/**
 * Every filesystem path the call reaches for, recorded rather than reasoned
 * about. server/items.js and server/parser.js both call `fs.thing(...)` as a
 * property of the module object, so replacing the property intercepts them, and
 * the window is kept to the one call.
 */
function recordingPaths(fn) {
  const seen = [];
  const original = new Map();
  const wrap = (name, count) => {
    const real = fs[name];
    if (typeof real !== 'function') return;
    original.set(name, real);
    fs[name] = function (...args) {
      for (const arg of args.slice(0, count)) {
        if (typeof arg === 'string') seen.push(arg);
        else if (Buffer.isBuffer(arg)) seen.push(arg.toString('utf8'));
      }
      return real.apply(this, args);
    };
  };
  for (const name of ONE_PATH) wrap(name, 1);
  for (const name of TWO_PATHS) wrap(name, 2);
  try {
    return { value: fn(), seen };
  } finally {
    for (const [name, real] of original) fs[name] = real;
  }
}

function treeOf(root) {
  const found = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.set(path.relative(root, full), fs.readFileSync(full).toString('base64'));
    }
  };
  walk(root);
  return found;
}

function changedBetween(before, after) {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((name) => before.get(name) !== after.get(name)).sort();
}

describe('nothing in an item reaches a path join (T-0486)', () => {
  // Every value carries this token, and the store's own path cannot contain it.
  // That is what makes the assertion below about the PAYLOAD rather than about
  // whatever a temporary directory happens to be called.
  const TOKEN = 'T0486ESCAPE';
  const PATH_SHAPED = [
    `../../../../etc/${TOKEN}`,
    `..\\..\\..\\Windows\\System32\\${TOKEN}`,
    `C:\\${TOKEN}\\SAM`,
    `/etc/${TOKEN}`,
    `\\\\.\\CON\\${TOKEN}`,
    `doc/items.md/../${TOKEN}`,
    `DOC/ITEMS.MD/${TOKEN}`,
    `%2e%2e%2f${TOKEN}`,
    `NUL.${TOKEN}`,
    `${TOKEN}\u0000.md`,
  ];

  function pathShapedItem() {
    return validItem({
      producer: PATH_SHAPED[0],
      item_id: PATH_SHAPED[1],
      statement: PATH_SHAPED.join(' | '),
      evidence: PATH_SHAPED.map((ref, i) => ({ type: i % 2 ? 'artifact' : 'git', ref, at: `${TOKEN}-at-${i}` })),
      context: Object.fromEntries(PATH_SHAPED.map((p, i) => [`k${i}`, p])),
    });
  }

  it('records every path the accept reaches for, and none of them comes from the payload', () => {
    const backlog = makeRoot();
    const root = path.dirname(path.dirname(backlog));
    // Warm the path first: a lazily loaded module inside the window would be a
    // read of a repository file that has nothing to do with the payload.
    acceptItem(backlog, validItem({ item_id: 'warm-up' }));

    const { seen } = recordingPaths(() => acceptItem(backlog, pathShapedItem()));

    // Without this the two assertions below pass just as well when the
    // interception recorded nothing at all.
    assert.ok(seen.length >= 3, `only ${seen.length} filesystem calls were intercepted; the recorder is not working`);
    assert.ok(
      seen.some((p) => path.resolve(p) === path.resolve(itemsPathFor(backlog) + '.tmp')),
      `the store write was not among the recorded paths: ${JSON.stringify(seen)}`
    );

    for (const p of seen) {
      const resolved = path.resolve(p);
      assert.ok(
        resolved === path.resolve(root) || pathWithin(root, resolved),
        `the accept reached outside the project: ${p}`
      );
      assert.ok(
        !resolved.toUpperCase().includes(TOKEN),
        `a payload value reached the filesystem as a path: ${p}`
      );
    }
  });

  it('builds the same store path whatever the payload says', () => {
    const backlog = makeRoot();
    const benign = itemsPathFor(backlog);
    acceptItem(backlog, pathShapedItem());
    assert.strictEqual(itemsPathFor(backlog), benign);
    assert.strictEqual(path.basename(benign), 'items.md');
  });

  it('creates no file anywhere in the project except the store itself', () => {
    const backlog = makeRoot();
    const root = path.dirname(path.dirname(backlog));
    const before = treeOf(root);
    acceptItem(backlog, pathShapedItem());
    assert.deepStrictEqual(changedBetween(before, treeOf(root)), [path.join('doc', 'items.md')]);
  });

  it('keeps the path-shaped values as data, readable exactly as they were sent', () => {
    const backlog = makeRoot();
    acceptItem(backlog, pathShapedItem());
    const [item] = readItems(backlog).items;
    assert.strictEqual(item.producer, PATH_SHAPED[0]);
    assert.strictEqual(item.item_id, PATH_SHAPED[1]);
    assert.deepStrictEqual(
      item.evidence.map((e) => e.ref),
      PATH_SHAPED
    );
    for (const [i, value] of PATH_SHAPED.entries()) assert.strictEqual(item.raw.context[`k${i}`], value);
  });
});

describe('an unknown name is read as UNKNOWN, never refused and never observed (T-0486)', () => {
  // The deliberate half of the card: refusing an unrecognised type would make
  // briefboard's vocabulary a gate on the producer's, and would contradict the
  // rule it is meant to serve — the class comes from the type, and a type this
  // build cannot place is exactly what UNKNOWN is for.
  const UNKNOWN_TYPES = [
    'telepathy',
    'Git', // a known type in the wrong case is not that type
    'GIT',
    ' git',
    'git ',
    '__proto__', // a name that is a property of every object is not a known type
    'constructor',
    'toString',
    'hasOwnProperty',
  ];

  for (const type of UNKNOWN_TYPES) {
    it(`reads ${JSON.stringify(type)} as UNKNOWN and stores it`, () => {
      const backlog = makeRoot();
      const answer = acceptItem(backlog, validItem({ evidence: [{ type, ref: 'a hunch' }] }));
      assert.strictEqual(answer.evidence[0].class, UNKNOWN_EVIDENCE_CLASS, `${type} was placed`);

      const [item] = readItems(backlog).items;
      assert.strictEqual(item.evidence[0].class, UNKNOWN_EVIDENCE_CLASS);
      assert.notStrictEqual(item.evidence[0].class, 'OBSERVED');
      assert.strictEqual(item.evidence[0].type, type, 'the unrecognised reference was not preserved');
    });
  }

  it('and the known types still place, so the rule above is not "everything is UNKNOWN"', () => {
    const backlog = makeRoot();
    const answer = acceptItem(
      backlog,
      validItem({ evidence: Object.keys(EVIDENCE_CLASSES).map((type) => ({ type, ref: `ref-${type}` })) })
    );
    for (const entry of answer.evidence) assert.strictEqual(entry.class, EVIDENCE_CLASSES[entry.type]);
  });
});

describe('a reference to something that does not exist is a claim, not a refusal (T-0486)', () => {
  // The board never dereferences a ref (the contract says so), so it cannot know
  // whether the producer's world contains it. Refusing would be the board
  // asserting more than it establishes; storing it is what leaves the claim
  // visible and unresolved.
  const DANGLING = [
    { type: 'session', ref: 'T-9999-2099-01-01' },
    { type: 'git', ref: '0000000000000000000000000000000000000000' },
    { type: 'artifact', ref: 'doc/brief/T-9999-01-nothing.md', at: 'deadbeef' },
    { type: 'report', ref: 'T-9999' },
    { type: 'ai', ref: 'audit/does-not-exist.json' },
  ];

  it('stores a dangling reference, derives its class, and creates no task', () => {
    const backlog = makeRoot();
    const before = fs.readFileSync(backlog);
    const answer = acceptItem(backlog, validItem({ evidence: DANGLING }));

    assert.strictEqual(answer.ok, true);
    assert.deepStrictEqual(
      answer.evidence.map((e) => e.class),
      DANGLING.map((e) => EVIDENCE_CLASSES[e.type])
    );
    assert.ok(before.equals(fs.readFileSync(backlog)), 'a dangling reference rewrote doc/backlog.md');
    assert.deepStrictEqual(
      parseBacklog(fs.readFileSync(backlog, 'utf8')).map((t) => t.id),
      ['T-0001'],
      'a reference to T-9999 created it'
    );
  });

  it('and reaches for nothing on account of the reference', () => {
    const backlog = makeRoot();
    acceptItem(backlog, validItem({ item_id: 'warm-up' }));
    const { seen } = recordingPaths(() => acceptItem(backlog, validItem({ evidence: DANGLING })));
    for (const p of seen) {
      assert.ok(!p.includes('T-9999'), `the board went looking for a reference it was handed: ${p}`);
      assert.ok(!p.includes('deadbeef'), `the board resolved the commit an artifact is read at: ${p}`);
    }
  });
});

describe('a payload that contradicts itself is resolved by derivation, not by refusal (T-0486)', () => {
  // Every contradiction this contract can carry is between what the producer
  // ASSERTS and what the board DERIVES, and §7 already decides those: the
  // derivation wins and the assertion is carried where it can be seen. A
  // refusal code here would have no case behind it.
  it('carries a class, a received time and a foreign version, and lets none of them win', () => {
    const backlog = makeRoot();
    const answer = acceptItem(
      backlog,
      validItem({
        class: 'OBSERVED',
        received: '1999-01-01 00:00:00',
        evidence: [{ type: 'report', ref: 'the worker says so', class: 'OBSERVED', at: 'now' }],
      })
    );
    assert.strictEqual(answer.evidence[0].class, 'REPORTED');

    const [item] = readItems(backlog).items;
    assert.strictEqual(item.evidence[0].class, 'REPORTED');
    assert.deepStrictEqual(item.foreign.sort(), ['class', 'received']);
    assert.notStrictEqual(item.received, '1999-01-01 00:00:00');
    assert.strictEqual(item.raw.received, '1999-01-01 00:00:00', 'the planted key was dropped instead of carried');
  });

  // JSON.parse keeps the last of a repeated key, so the duplicate is invisible
  // by the time an item exists. What matters is that the value VALIDATED and the
  // value STORED are the same one — a validator reading the first occurrence and
  // a writer storing the second is the shape this asserts against.
  it('validates and stores the same value when a key is sent twice', () => {
    const backlog = makeRoot();
    const raw =
      `{"schema_version":${SCHEMA_VERSION},` +
      '"producer":"first","producer":"second",' +
      '"item_id":"dup","statement":"one","statement":"two",' +
      '"evidence":[{"type":"git","ref":"aaa","ref":"bbb"}]}';
    const answer = acceptItem(backlog, JSON.parse(raw));

    const [item] = readItems(backlog).items;
    assert.strictEqual(answer.producer, item.producer, 'the answer and the store disagree about the producer');
    assert.strictEqual(item.producer, 'second');
    assert.strictEqual(item.statement, 'two');
    assert.strictEqual(item.evidence[0].ref, 'bbb');
  });

  it('refuses a duplicated key whose last value is the unusable one', () => {
    const backlog = makeRoot();
    const raw = `{"schema_version":${SCHEMA_VERSION},"producer":"first","producer":"","item_id":"d","statement":"s"}`;
    const e = refusal(() => acceptItem(backlog, JSON.parse(raw)));
    assert.ok(e, 'the first occurrence was validated and the second stored');
    assert.strictEqual(e.reason, 'empty-field');
  });
});
