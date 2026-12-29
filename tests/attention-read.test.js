'use strict';

// The attention envelope on the read path (T-0509).
//
// The claim under test is narrow and it is mostly a claim about what did NOT
// happen: the item contract is unchanged, the boundary refuses nothing new, and
// everything the board now understands about attention is DERIVED when an item
// is read. So the first block here is about server/item-schema.v1.json holding
// still, and the rest is about a reading.
//
// The route that records a decision is tests/decision-api.test.js; the two new
// fixtures are also driven through POST /api/item by
// tests/item-neutrality.test.js, which owns the vocabulary claim about them.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { DEFAULT_FETCH_TIMEOUT_MS } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { stripProse } = require('./helpers/js-source.js');
const {
  SCHEMA_FILE,
  SCHEMA_VERSION,
  ATTENTION_KIND,
  ATTENTION_CONTEXT_KEYS,
  ATTENTION_GROUPS,
  UNCATEGORISED_ATTENTION,
  attentionGroup,
  acceptItem,
  readItems,
} = require('../server/items.js');
const { parseSubject, itemSubjectId } = require('../server/decisions.js');

const ROOT = path.join(__dirname, '..');
const PRODUCER = path.join(__dirname, 'fixtures', 'item-producer.mjs');
const SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8'));

const BACKLOG_FIXTURE =
  '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n';

const activeServers = [];
const activeRoots = [];

function makeRoot() {
  const root = tempDir('briefboard-attention-read-');
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), BACKLOG_FIXTURE);
  return path.join(root, 'doc', 'backlog.md');
}

async function setup() {
  const backlog = makeRoot();
  const server = await startBoard(path.dirname(path.dirname(backlog)));
  activeServers.push(server);
  return { server, backlog };
}

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

/** A minimal valid item; `over` replaces whole top-level fields. */
function item(over = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: 'north-yard-relay',
    item_id: 'ny-0001',
    statement: 'something happened somewhere else',
    ...over,
  };
}

/** The one record a store holding exactly one item reads back. */
function only(backlog) {
  const { items, unreadable } = readItems(backlog);
  assert.strictEqual(unreadable, 0, 'the store held a block this version could not read');
  assert.strictEqual(items.length, 1, `expected one stored item, found ${items.length}`);
  return items[0];
}

function readOne(backlog, context) {
  acceptItem(backlog, item({ context }));
  return only(backlog).attention;
}

// ---------------------------------------------------------------------------
// The contract did not change. Everything else in this file is a reading, and a
// reading that had cost the boundary a new refusal would have broken every
// producer already writing against version 1.
// ---------------------------------------------------------------------------

describe('server/item-schema.v1.json is untouched by the attention envelope (T-0509)', () => {
  it('declares exactly the fields it declared before, required exactly as before', () => {
    assert.deepStrictEqual(Object.keys(SCHEMA.properties), [
      'schema_version',
      'producer',
      'item_id',
      'statement',
      'evidence',
      'context',
    ]);
    assert.deepStrictEqual(SCHEMA.required, ['schema_version', 'producer', 'item_id', 'statement']);
    assert.strictEqual(SCHEMA.properties.schema_version.const, 1);
  });

  it('names no envelope key anywhere: the convention is read, never validated', () => {
    const text = fs.readFileSync(SCHEMA_FILE, 'utf8');
    for (const key of ATTENTION_CONTEXT_KEYS.filter((k) => k !== 'kind')) {
      assert.ok(!text.includes(key), `the contract names \`${key}\`; the envelope must stay off the schema`);
    }
    assert.ok(!text.includes(ATTENTION_KIND), 'the contract names the envelope declaration itself');
  });

  it('accepts an envelope whose every value is of a type the reading rejects — nothing new is refused', async () => {
    const { server, backlog } = await setup();
    const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);
    const wrong = item({
      context: {
        kind: ATTENTION_KIND,
        category: 7,
        why: null,
        what_changed: [],
        recommendation: null,
        confidence: null,
        uncertainty: null,
        limitations: 'not a list',
        responses: { approve: true },
      },
    });
    const { status, body } = await submitItem(server.baseUrl, wrong, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
    assert.strictEqual(status, 201, JSON.stringify(body));
    const stored = only(backlog);
    assert.strictEqual(stored.attention.declared, true);
    assert.deepStrictEqual(stored.attention.group, UNCATEGORISED_ATTENTION);
    // Every one of them read as absent rather than as itself, and every one of
    // them is still in the store exactly as sent.
    assert.deepStrictEqual(stored.raw.context, wrong.context);
  });

  for (const [name, fixture, build] of [
    ['signal', './fixtures/item-fixture-signal.js', 'buildSignalItem'],
    ['run', './fixtures/item-fixture-run.js', 'buildRunItem'],
  ]) {
    it(`the ${name} fixture, unchanged, is accepted and read back with the same bytes`, async () => {
      const { server, backlog } = await setup();
      const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);
      const payload = require(fixture)[build]();
      const { status, body } = await submitItem(server.baseUrl, payload, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
      assert.strictEqual(status, 201, JSON.stringify(body));
      const stored = only(backlog);
      // Byte-for-byte, key order included: a reading that had moved anything out
      // of the payload would show up here first.
      assert.strictEqual(JSON.stringify(stored.raw), JSON.stringify(payload));
      // And it declared no envelope, so it reads as one that declared none.
      assert.strictEqual(stored.attention.declared, false);
      assert.strictEqual(stored.attention.group, UNCATEGORISED_ATTENTION);
    });
  }
});

// ---------------------------------------------------------------------------
// The group table.
// ---------------------------------------------------------------------------

describe('attentionGroup() derives a group and fails closed (T-0509)', () => {
  it('each of the four canonical categories derives its own group', () => {
    assert.deepStrictEqual(
      Object.entries(ATTENTION_GROUPS),
      [
        ['needs-decision', 'NEEDS_DECISION'],
        ['worth-reviewing', 'WORTH_REVIEWING'],
        ['informational', 'INFORMATIONAL'],
        ['suppressed', 'SUPPRESSED'],
      ],
      'the category vocabulary changed; it is taken from what producers really send'
    );
    for (const [category, group] of Object.entries(ATTENTION_GROUPS)) {
      assert.strictEqual(attentionGroup(category), group);
    }
  });

  it('anything else reads as UNCATEGORISED, and never as NEEDS_DECISION', () => {
    const notCategories = [
      // The underscore spelling is deliberately NOT a second accepted form: it
      // reads as uncategorised, visibly, rather than being folded into a group
      // the producer did not name.
      'worth_reviewing',
      'needs_decision',
      'NEEDS-DECISION',
      ' needs-decision',
      'needs-decision ',
      'urgent',
      '',
      undefined,
      null,
      7,
      true,
      ['needs-decision'],
      { category: 'needs-decision' },
    ];
    for (const value of notCategories) {
      assert.strictEqual(
        attentionGroup(value),
        UNCATEGORISED_ATTENTION,
        `${JSON.stringify(value)} derived a group instead of reading as uncategorised`
      );
    }
  });

  it('is the only place a category becomes a group: no second table in server/, tools/ or ui/', () => {
    const groups = Object.values(ATTENTION_GROUPS);
    const files = [];
    for (const dir of ['server', 'tools', 'ui']) {
      for (const name of fs.readdirSync(path.join(ROOT, dir))) {
        if (/\.(js|mjs|html|json)$/.test(name)) files.push(path.join(dir, name));
      }
    }
    const naming = files.filter((rel) => {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      return groups.some((group) => text.includes(group));
    });
    // ui/index.html joined this list with T-0510 and is not a second copy of
    // the table. The attention view is HANDED the group this function derived
    // and has to name it — to order the four sections and to label them — the
    // same way the client names a trust CLASS it did not derive. The list is
    // pinned rather than opened up: a third file naming a group still fails.
    assert.deepStrictEqual(
      naming,
      [path.join('server', 'items.js'), path.join('ui', 'index.html')],
      'a group name is spelled outside server/items.js and the client; the derivation has a second copy'
    );
    // What a second copy would actually need is the INPUT side — a category —
    // and nothing outside this file has one. Checked on the two hyphenated
    // spellings, which cannot occur by coincidence; the whole property, over
    // the renderer's own source and every category, is asserted by
    // tests/item-presentation.test.js ("the client holds no map, object or
    // switch turning a category into a group").
    for (const rel of files.filter((f) => f !== path.join('server', 'items.js'))) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const category of ['needs-decision', 'worth-reviewing']) {
        assert.ok(!text.includes(category), `${rel} spells the category "${category}"`);
      }
    }
    const client = fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8');
    assert.ok(!/\battentionGroup\b/.test(client), 'the client reimplements attentionGroup()');
    // The definition, not the name: the client's own comment says where the
    // table lives, and a scan that forbade writing that down would be a scan
    // against documenting the rule.
    assert.ok(!/ATTENTION_GROUPS\s*=/.test(client), 'the client carries the table itself');
  });
});

// ---------------------------------------------------------------------------
// The reading itself.
// ---------------------------------------------------------------------------

describe('the envelope is opt-in: an item that declared none reads as one that declared none (T-0509)', () => {
  const EMPTY = {
    declared: false,
    source_label: '',
    category: '',
    group: UNCATEGORISED_ATTENTION,
    why: '',
    change: '',
    recommendation: '',
    confidence: '',
    uncertainty: [],
    limitations: [],
    responses: [],
  };

  it('an item with no context at all', () => {
    const backlog = makeRoot();
    acceptItem(backlog, item());
    assert.deepStrictEqual(only(backlog).attention, EMPTY);
  });

  it('an item whose context carries the envelope keys but declares no envelope', () => {
    // The case the whole opt-in exists for: a producer using `category` for a
    // meaning of its own is carried and uninterpreted, exactly as before.
    const backlog = makeRoot();
    const context = { category: 'needs-decision', why: 'mine, not yours', responses: ['approve'] };
    assert.deepStrictEqual(readOne(backlog, context), EMPTY);
    assert.deepStrictEqual(only(backlog).raw.context, context);
  });

  it('an item whose kind is some other string', () => {
    const backlog = makeRoot();
    assert.deepStrictEqual(readOne(backlog, { kind: 'attention', category: 'needs-decision' }), EMPTY);
  });

  it('an item whose kind is not a string at all', () => {
    const backlog = makeRoot();
    assert.deepStrictEqual(readOne(backlog, { kind: ['attention-item'], category: 'suppressed' }), EMPTY);
  });
});

describe('a declared envelope is read field by field (T-0509)', () => {
  it('carries what the producer sent, and maps what_changed to `change` here and nowhere else', () => {
    const backlog = makeRoot();
    const attention = readOne(backlog, {
      kind: ATTENTION_KIND,
      source_label: 'The Producer Says This',
      category: 'worth-reviewing',
      why: 'the reason',
      what_changed: 'what moved',
      recommendation: 'what the producer would do',
      confidence: 'medium',
      uncertainty: ['one thing nobody knows'],
      limitations: ['one thing this cannot see', 'another'],
      responses: ['approve', 'reject', 'note'],
    });
    assert.deepStrictEqual(attention, {
      declared: true,
      source_label: 'The Producer Says This',
      category: 'worth-reviewing',
      group: 'WORTH_REVIEWING',
      why: 'the reason',
      change: 'what moved',
      recommendation: 'what the producer would do',
      confidence: 'medium',
      uncertainty: ['one thing nobody knows'],
      limitations: ['one thing this cannot see', 'another'],
      responses: ['approve', 'reject', 'note'],
    });
  });

  it('an unrecognised category is STORED and read back, and only its group fails closed', () => {
    const backlog = makeRoot();
    const attention = readOne(backlog, { kind: ATTENTION_KIND, category: 'blocked-on-somebody' });
    assert.strictEqual(attention.category, 'blocked-on-somebody');
    assert.strictEqual(attention.group, UNCATEGORISED_ATTENTION);
  });

  it('null reads as absent: `recommendation` and `uncertainty` arrive that way from a real producer', () => {
    const backlog = makeRoot();
    const attention = readOne(backlog, {
      kind: ATTENTION_KIND,
      category: 'informational',
      recommendation: null,
      uncertainty: null,
    });
    assert.strictEqual(attention.recommendation, '');
    assert.deepStrictEqual(attention.uncertainty, []);
    // Absent and null read the same way, which is what lets a surface draw
    // nothing for either without asking which it was.
    assert.strictEqual(attention.why, '');
    assert.deepStrictEqual(attention.limitations, []);
  });

  it('uncertainty and limitations stay two lists', () => {
    const backlog = makeRoot();
    const attention = readOne(backlog, {
      kind: ATTENTION_KIND,
      category: 'needs-decision',
      uncertainty: ['not known'],
      limitations: ['not measured'],
    });
    assert.deepStrictEqual(attention.uncertainty, ['not known']);
    assert.deepStrictEqual(attention.limitations, ['not measured']);
  });

  it('a non-string entry is dropped from either list and the rest survives', () => {
    const backlog = makeRoot();
    const attention = readOne(backlog, {
      kind: ATTENTION_KIND,
      category: 'needs-decision',
      uncertainty: ['first', 42, null, 'last'],
      limitations: [{ nested: true }, 'kept'],
      responses: ['approve', 7],
    });
    assert.deepStrictEqual(attention.uncertainty, ['first', 'last']);
    assert.deepStrictEqual(attention.limitations, ['kept']);
    assert.deepStrictEqual(attention.responses, ['approve']);
  });

  it('a list that is not an array reads as an empty list', () => {
    const backlog = makeRoot();
    const attention = readOne(backlog, {
      kind: ATTENTION_KIND,
      category: 'needs-decision',
      uncertainty: 'one long sentence',
      limitations: { first: 'no' },
      responses: 'approve',
    });
    assert.deepStrictEqual(attention.uncertainty, []);
    assert.deepStrictEqual(attention.limitations, []);
    assert.deepStrictEqual(attention.responses, []);
  });

  // T-0551. `typeof entry === 'string'` dropped a null, a number and an object
  // and let `''` through, so the board said the producer had said one thing —
  // an empty bullet in the detail and `1 uncertainty` on the card. One `it` per
  // list because it is one reader for three fields, and a single assertion over
  // all three would go green on a fix that reached only the one reported.
  for (const list of ['uncertainty', 'limitations', 'responses']) {
    it(`an empty string in \`${list}\` is not an entry`, () => {
      const backlog = makeRoot();
      const attention = readOne(backlog, {
        kind: ATTENTION_KIND,
        category: 'needs-decision',
        [list]: ['said', '', 'also said'],
      });
      assert.deepStrictEqual(attention[list], ['said', 'also said']);
    });

    it(`a \`${list}\` of nothing but empty strings reads as an empty list`, () => {
      const backlog = makeRoot();
      const attention = readOne(backlog, {
        kind: ATTENTION_KIND,
        category: 'needs-decision',
        [list]: ['', '   ', '\t\n'],
      });
      assert.deepStrictEqual(attention[list], []);
    });
  }

  it('the reading is a reading: the empty string is still in `context` and in `raw` (T-0551)', () => {
    // The rule readAttention()'s own docblock states. Absence is what the
    // SURFACE is told; nothing is taken out of the store, so a producer
    // debugging its own payload still sees exactly what it sent.
    const backlog = makeRoot();
    const context = {
      kind: ATTENTION_KIND,
      category: 'needs-decision',
      uncertainty: ['', 'said'],
      limitations: [''],
      responses: ['', 'approve'],
    };
    acceptItem(backlog, item({ context }));
    const record = only(backlog);
    assert.deepStrictEqual(record.attention.uncertainty, ['said']);
    assert.deepStrictEqual(record.attention.limitations, []);
    assert.deepStrictEqual(record.attention.responses, ['approve']);
    assert.deepStrictEqual(record.context, context);
    assert.deepStrictEqual(record.raw.context, context);
    assert.deepStrictEqual(record.context.uncertainty, ['', 'said']);
    assert.deepStrictEqual(record.raw.context.limitations, ['']);
  });

  it('an entry that only LOOKS empty is kept verbatim, spaces and all (T-0551)', () => {
    // Emptiness is judged on the trimmed value; the value is not trimmed. A
    // reading that returned `'padded'` would have edited what the producer said.
    const backlog = makeRoot();
    const attention = readOne(backlog, {
      kind: ATTENTION_KIND,
      category: 'needs-decision',
      uncertainty: ['  padded  '],
    });
    assert.deepStrictEqual(attention.uncertainty, ['  padded  ']);
  });

  it('a declared `responses` list restricts nothing: it is read as information, not authority', () => {
    const backlog = makeRoot();
    const attention = readOne(backlog, { kind: ATTENTION_KIND, category: 'needs-decision', responses: ['approve'] });
    assert.deepStrictEqual(attention.responses, ['approve']);
    // The recordable types are the board's own and are not derived from this.
    const { DECISION_TYPES } = require('../server/decisions.js');
    assert.deepStrictEqual(DECISION_TYPES, ['approve', 'reject', 'note']);
  });

  it('takes nothing out of `context`: the stored bytes still hold every envelope key', () => {
    const backlog = makeRoot();
    const context = {
      kind: ATTENTION_KIND,
      category: 'worth-reviewing',
      why: 'because',
      what_changed: 'this did',
      recommendation: null,
      confidence: 'high',
      uncertainty: null,
      limitations: ['one'],
      responses: ['approve', 'reject', 'note'],
      the_producers_own_key: { kept: 'verbatim' },
    };
    acceptItem(backlog, item({ context }));
    const stored = only(backlog);
    assert.strictEqual(JSON.stringify(stored.context), JSON.stringify(context));
    assert.strictEqual(JSON.stringify(stored.raw.context), JSON.stringify(context));
    assert.match(fs.readFileSync(path.join(path.dirname(backlog), 'items.md'), 'utf8'), /the_producers_own_key/);
  });
});

describe('confidence is carried verbatim and never converted (T-0509)', () => {
  it('a string stays that string', () => {
    for (const value of ['high', 'medium', 'not-assessed', 'somewhere between the two']) {
      assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, confidence: value }).confidence, value);
    }
  });

  it('a number becomes its own decimal string, unscaled', () => {
    const backlog = makeRoot();
    assert.strictEqual(readOne(backlog, { kind: ATTENTION_KIND, confidence: 0.82 }).confidence, '0.82');
    assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, confidence: 3 }).confidence, '3');
    assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, confidence: 0 }).confidence, '0');
  });

  it('anything else reads as absent', () => {
    for (const value of [null, true, ['high'], { level: 'high' }]) {
      assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, confidence: value }).confidence, '');
    }
  });

  it('no arithmetic, comparison, bucket or ordering is applied to it anywhere in server/', () => {
    // Prose is stripped first: a COMMENT saying the value is never scaled would
    // otherwise be read as the scaling it forbids (the same reading
    // tests/item-neutrality.test.js makes for the same reason).
    const offending = [];
    for (const name of fs.readdirSync(path.join(ROOT, 'server'))) {
      if (!name.endsWith('.js')) continue;
      const code = stripProse(fs.readFileSync(path.join(ROOT, 'server', name), 'utf8'));
      code.split('\n').forEach((line, i) => {
        if (!/\bconfidence\b/.test(line)) return;
        // What a conversion would look like: arithmetic, a comparison, a
        // rounding, a threshold, a sort, or a number sitting on the same line.
        if (/[<>]|[-+*/%]=|\+\+|--|\bMath\.|toFixed|parseFloat|parseInt|Number\(|\.sort\(|\d/.test(line)) {
          offending.push(`server/${name}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    assert.deepStrictEqual(offending, [], 'confidence is being converted somewhere in server/');
  });

  it('that scan fires on a line that really does convert it', () => {
    const planted = 'const level = attention.confidence * 100;';
    assert.match(planted, /[<>]|[-+*/%]=|\+\+|--|\bMath\.|toFixed|parseFloat|parseInt|Number\(|\.sort\(|\d/);
  });
});

// ---------------------------------------------------------------------------
// The source label (T-0515): the same convention, one key wider.
//
// The claim is deliberately small — a producer may SAY what to call it — and
// what these tests are really about is everything the board still does not do
// with a producer string when it is not told.
// ---------------------------------------------------------------------------

describe('an optional source label is read out of a declared envelope (T-0515)', () => {
  it('a declared label reads back as the producer wrote it, character for character', () => {
    // Including one that looks like an identifier and one that is already
    // ugly: the reading is not a place where anything is tidied.
    for (const label of [
      'Tidewater Survey Network',
      'north-yard-relay',
      'Ops  (west)  —  overnight',
      '  leading and trailing spaces  ',
      'ЗАГЛАВНЫЕ и строчные',
    ]) {
      assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, source_label: label }).source_label, label);
    }
  });

  it('an absent key reads as absent', () => {
    assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, category: 'informational' }).source_label, '');
  });

  it('null reads as absent', () => {
    assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, source_label: null }).source_label, '');
  });

  it('an empty string reads as absent', () => {
    assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, source_label: '' }).source_label, '');
  });

  it('a number reads as absent — unlike `confidence`, this is not a self-report to carry verbatim', () => {
    assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, source_label: 7 }).source_label, '');
  });

  it('an array reads as absent', () => {
    assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, source_label: ['Tidewater'] }).source_label, '');
  });

  it('an object reads as absent', () => {
    assert.strictEqual(readOne(makeRoot(), { kind: ATTENTION_KIND, source_label: { en: 'Tidewater' } }).source_label, '');
  });

  it('is present on every record, declared or not, so a client needs no absence test', () => {
    const backlog = makeRoot();
    acceptItem(backlog, item({ item_id: 'no-envelope' }));
    acceptItem(backlog, item({ item_id: 'envelope-no-label', context: { kind: ATTENTION_KIND } }));
    acceptItem(backlog, item({ item_id: 'envelope-with-label', context: { kind: ATTENTION_KIND, source_label: 'Named' } }));
    const { items } = readItems(backlog);
    assert.deepStrictEqual(
      items.map((i) => [Object.hasOwn(i.attention, 'source_label'), i.attention.source_label]),
      [
        [true, ''],
        [true, ''],
        [true, 'Named'],
      ]
    );
  });

  it('an item that declares no envelope is untouched, source label included', () => {
    // The whole opt-in, restated for the new key: a producer already using
    // `source_label` for a meaning of its own is not read and not changed.
    const backlog = makeRoot();
    const context = { source_label: 'mine, not yours', category: 'needs-decision' };
    const attention = readOne(backlog, context);
    assert.strictEqual(attention.declared, false);
    assert.strictEqual(attention.source_label, '');
    assert.strictEqual(JSON.stringify(only(backlog).raw.context), JSON.stringify(context));
  });

  it('nothing is derived from the producer string when no label is sent (D.5)', () => {
    // What a "friendly name" implementation would have produced from each of
    // these, and what must NOT appear: the read says absent, and the surface
    // then has the producer string itself to show verbatim.
    for (const producer of ['north-yard-relay', 'tidewater_survey_net', 'ACME.relay']) {
      const backlog = makeRoot();
      acceptItem(backlog, item({ producer, context: { kind: ATTENTION_KIND, category: 'informational' } }));
      const stored = only(backlog);
      assert.strictEqual(stored.attention.source_label, '', `a label was derived from ${producer}`);
      assert.strictEqual(stored.producer, producer, 'the producer string itself was rewritten');
    }
  });

  it('a label belongs to the item that carried it and never to its producer (D.4: no catalogue)', () => {
    // The behaviour that separates generic metadata from an enrolment: the
    // same producer, labelled once and then not. A catalogue, a lookup table
    // or any per-producer memory would lend the first label to the second
    // item; the reading has nowhere to keep it.
    const backlog = makeRoot();
    acceptItem(backlog, item({ item_id: 'first', context: { kind: ATTENTION_KIND, source_label: 'Harbour Watch' } }));
    acceptItem(backlog, item({ item_id: 'second', context: { kind: ATTENTION_KIND } }));
    acceptItem(backlog, item({ item_id: 'third', context: { kind: ATTENTION_KIND, source_label: 'Harbour Watch, night desk' } }));
    const { items } = readItems(backlog);
    assert.deepStrictEqual(items.map((i) => [i.item_id, i.producer, i.attention.source_label]), [
      ['first', 'north-yard-relay', 'Harbour Watch'],
      ['second', 'north-yard-relay', ''],
      ['third', 'north-yard-relay', 'Harbour Watch, night desk'],
    ]);
  });

  it('the key stays in `context` and in `raw` exactly as it arrived, hostile type and all', () => {
    const backlog = makeRoot();
    const context = { kind: ATTENTION_KIND, category: 'needs-decision', source_label: { en: 'Tidewater', ru: 'Тайдуотер' } };
    acceptItem(backlog, item({ context }));
    const stored = only(backlog);
    assert.strictEqual(stored.attention.source_label, '');
    assert.strictEqual(JSON.stringify(stored.context), JSON.stringify(context));
    assert.strictEqual(JSON.stringify(stored.raw.context), JSON.stringify(context));
    assert.match(fs.readFileSync(path.join(path.dirname(backlog), 'items.md'), 'utf8'), /Тайдуотер/);
  });

  it('nothing new is refused: the boundary accepts a label of every type the reading rejects', async () => {
    const { server, backlog } = await setup();
    const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);
    const labels = [null, 7, true, ['a'], { en: 'a' }, ''];
    for (const [i, source_label] of labels.entries()) {
      const payload = item({ item_id: `hostile-${i}`, context: { kind: ATTENTION_KIND, source_label } });
      const { status, body } = await submitItem(server.baseUrl, payload, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
      assert.strictEqual(status, 201, JSON.stringify(body));
    }
    const { items } = readItems(backlog);
    assert.strictEqual(items.length, labels.length);
    assert.deepStrictEqual(items.map((i) => i.attention.source_label), labels.map(() => ''));
    items.forEach((stored, i) => {
      assert.strictEqual(JSON.stringify(stored.raw.context.source_label), JSON.stringify(labels[i]));
    });
  });

  it('no case, word or separator transformation touches a source anywhere in server/', () => {
    // The scan confidence gets, aimed at the other half of D.5. Prose is
    // stripped first, so a COMMENT saying a name is never derived is not read
    // as the derivation it forbids.
    const derives = /toUpperCase|toLowerCase|charAt|\.replace\(|\.split\(|padStart|padEnd|\btitle[cC]ase/;
    const offending = [];
    for (const name of fs.readdirSync(path.join(ROOT, 'server'))) {
      if (!name.endsWith('.js')) continue;
      const code = stripProse(fs.readFileSync(path.join(ROOT, 'server', name), 'utf8'));
      code.split('\n').forEach((line, i) => {
        if (!/\bsource_label\b|\bproducer\b/.test(line)) return;
        if (derives.test(line)) offending.push(`server/${name}:${i + 1}: ${line.trim()}`);
      });
    }
    assert.deepStrictEqual(offending, [], 'a producer string or its label is being reshaped somewhere in server/');
    // The scan sees the thing it is for.
    assert.match('const label = item.producer.split("-").map(titleCase).join(" ");', derives);
  });
});

// ---------------------------------------------------------------------------
// The subject id, and the exposure the bare id leaves.
// ---------------------------------------------------------------------------

describe('a decision names an external item by its bare item_id (T-0509)', () => {
  it('itemSubjectId() answers the id, and the read shape carries it', () => {
    const backlog = makeRoot();
    acceptItem(backlog, item({ item_id: 'ny-0042' }));
    assert.strictEqual(itemSubjectId({ item_id: 'ny-0042' }), 'ny-0042');
    assert.strictEqual(only(backlog).subject_id, 'ny-0042');
  });

  it('answers an empty string for anything that is not an item with an id', () => {
    for (const value of [null, undefined, 'ny-0042', { item_id: 7 }, {}]) {
      assert.strictEqual(itemSubjectId(value), '');
    }
  });

  it("parseSubject('item:' + id) round-trips, id colons and all", () => {
    for (const id of ['ny-0042', 'a:b:c', '2026-09-03T01:14:00Z', 'urn:x:y:z']) {
      assert.deepStrictEqual(parseSubject(`item:${itemSubjectId({ item_id: id })}`), { kind: 'item', id });
    }
  });

  it('nothing in ui/ or tools/ builds that spelling for itself', () => {
    // The prefix as a literal — `'item:'`, `"item:"`, `` `item:` `` — is what a
    // second construction of the id would need. The word in a comment is not
    // one, which is why the pattern demands the quote.
    const built = /['"`]item:/;
    assert.ok(built.test("const subject = 'item:' + id;"), 'the probe pattern does not see a construction');
    for (const dir of ['ui', 'tools']) {
      for (const name of fs.readdirSync(path.join(ROOT, dir))) {
        if (!/\.(js|mjs|html)$/.test(name)) continue;
        const text = fs.readFileSync(path.join(ROOT, dir, name), 'utf8');
        assert.ok(!built.test(text), `${dir}/${name} constructs an item subject id of its own`);
      }
    }
  });
});

describe('subject_ambiguous records what the bare id cannot tell apart (T-0509)', () => {
  it('two CURRENT items from different producers sharing an item_id are both ambiguous', () => {
    const backlog = makeRoot();
    acceptItem(backlog, item({ producer: 'north-yard-relay', item_id: 'shared-1' }));
    acceptItem(backlog, item({ producer: 'south-yard-relay', item_id: 'shared-1' }));
    const { items } = readItems(backlog);
    assert.deepStrictEqual(items.map((i) => [i.producer, i.current, i.subject_ambiguous]), [
      ['north-yard-relay', true, true],
      ['south-yard-relay', true, true],
    ]);
  });

  it('two revisions of ONE pair are not: the same producer said it twice', () => {
    const backlog = makeRoot();
    acceptItem(backlog, item({ item_id: 'shared-1', statement: 'first' }));
    acceptItem(backlog, item({ item_id: 'shared-1', statement: 'second' }));
    const { items } = readItems(backlog);
    assert.deepStrictEqual(items.map((i) => [i.current, i.subject_ambiguous]), [
      [false, false],
      [true, false],
    ]);
  });

  it('a store where every id is distinct flags nothing', () => {
    const backlog = makeRoot();
    acceptItem(backlog, item({ producer: 'north-yard-relay', item_id: 'a' }));
    acceptItem(backlog, item({ producer: 'south-yard-relay', item_id: 'b' }));
    assert.deepStrictEqual(readItems(backlog).items.map((i) => i.subject_ambiguous), [false, false]);
  });

  it('a superseded revision of an ambiguous id is ambiguous too — a decision cannot reach it either', () => {
    const backlog = makeRoot();
    acceptItem(backlog, item({ producer: 'north-yard-relay', item_id: 'shared-1', statement: 'first' }));
    acceptItem(backlog, item({ producer: 'north-yard-relay', item_id: 'shared-1', statement: 'second' }));
    acceptItem(backlog, item({ producer: 'south-yard-relay', item_id: 'shared-1' }));
    assert.deepStrictEqual(readItems(backlog).items.map((i) => i.subject_ambiguous), [true, true, true]);
  });
});

// ---------------------------------------------------------------------------
// The shapes a real store holds. Not a copy of one — the combinations of
// absent, `null` and present that a live producer really emits, rebuilt here in
// this repository's own words.
// ---------------------------------------------------------------------------

describe('a store of real shapes parses, reads and groups (T-0509)', () => {
  const SHAPES = [
    {
      // Fully populated: every key present, confidence a word, a change and two
      // lists.
      producer: 'north-yard-relay',
      item_id: 'ny-full',
      context: {
        kind: ATTENTION_KIND,
        category: 'worth-reviewing',
        why: 'the outside source answered within its bounds',
        what_changed: 'the outside source answered again',
        recommendation: 'look at it before the next pass',
        confidence: 'high',
        uncertainty: null,
        limitations: ['nothing here has been checked against an outcome'],
        responses: ['approve', 'reject', 'note'],
        run_label: 'ny-2026-09-03',
      },
      expect: { group: 'WORTH_REVIEWING', confidence: 'high', uncertainty: [], limitations: 1, responses: 3 },
    },
    {
      // `recommendation` null, `uncertainty` absent, confidence a word that is
      // not a level at all.
      producer: 'north-yard-relay',
      item_id: 'ny-null-recommendation',
      context: {
        kind: ATTENTION_KIND,
        category: 'informational',
        why: 'a deliberate check, and nothing more than that',
        recommendation: null,
        confidence: 'not-assessed',
        limitations: ['the thresholds are examples and nothing validates them'],
        responses: ['approve', 'reject', 'note'],
        run_label: 'ny-2026-09-03',
      },
      expect: { group: 'INFORMATIONAL', confidence: 'not-assessed', uncertainty: [], limitations: 1, responses: 3 },
    },
    {
      // Declares almost nothing: two keys the reading knows, and two of the
      // producer's own. This is the shape a generic surface has to draw.
      producer: 'north-yard-relay',
      item_id: 'ny-bare',
      context: { kind: ATTENTION_KIND, category: 'informational', run_label: 'ny-control', trial: 'control' },
      expect: { group: 'INFORMATIONAL', confidence: '', uncertainty: [], limitations: 0, responses: 0 },
    },
    {
      // A category nobody here has heard of, on an otherwise complete envelope.
      producer: 'south-yard-relay',
      item_id: 'sy-unknown-category',
      context: {
        kind: ATTENTION_KIND,
        category: 'awaiting-somebody-else',
        why: 'the producer has its own word for this',
        confidence: 'medium',
        responses: ['approve', 'reject', 'note'],
      },
      expect: { group: 'UNCATEGORISED', confidence: 'medium', uncertainty: [], limitations: 0, responses: 3 },
    },
    {
      // No envelope at all, in the same store: it must read as absent rather
      // than pick anything up from its neighbours.
      producer: 'south-yard-relay',
      item_id: 'sy-plain',
      context: { run_label: 'sy-2026-09-03' },
      expect: { group: 'UNCATEGORISED', confidence: '', uncertainty: [], limitations: 0, responses: 0 },
    },
  ];

  function storeOfShapes(extra = []) {
    const backlog = makeRoot();
    for (const shape of [...SHAPES, ...extra]) {
      acceptItem(
        backlog,
        item({ producer: shape.producer, item_id: shape.item_id, statement: 'read the envelope', context: shape.context })
      );
    }
    return backlog;
  }

  it('every shape reads back, with the group its category derives', () => {
    const backlog = storeOfShapes();
    const { items, unreadable } = readItems(backlog);
    assert.strictEqual(unreadable, 0);
    assert.strictEqual(items.length, SHAPES.length);
    items.forEach((stored, i) => {
      const shape = SHAPES[i];
      const where = `${shape.item_id}`;
      assert.strictEqual(stored.attention.declared, shape.context.kind === ATTENTION_KIND, where);
      assert.strictEqual(stored.attention.group, shape.expect.group, where);
      assert.strictEqual(stored.attention.confidence, shape.expect.confidence, where);
      assert.deepStrictEqual(stored.attention.uncertainty, shape.expect.uncertainty, where);
      assert.strictEqual(stored.attention.limitations.length, shape.expect.limitations, where);
      assert.strictEqual(stored.attention.responses.length, shape.expect.responses, where);
      assert.strictEqual(stored.subject_id, shape.item_id, where);
      assert.strictEqual(stored.subject_ambiguous, false, `${where} is ambiguous in a store of distinct ids`);
      // The producer's own keys are still there, untouched by the reading.
      assert.strictEqual(JSON.stringify(stored.raw.context), JSON.stringify(shape.context), where);
    });
  });

  it('the same store with one id reused by the other producer flags exactly those two', () => {
    const backlog = storeOfShapes([
      { producer: 'south-yard-relay', item_id: 'ny-bare', context: { kind: ATTENTION_KIND, category: 'suppressed' } },
    ]);
    const flagged = readItems(backlog).items.filter((i) => i.subject_ambiguous).map((i) => [i.producer, i.item_id]);
    assert.deepStrictEqual(flagged, [
      ['north-yard-relay', 'ny-bare'],
      ['south-yard-relay', 'ny-bare'],
    ]);
  });
});

// ---------------------------------------------------------------------------
// The third reading (T-0518): what the envelope reading did NOT consume.
//
// `foreign` names the top-level keys this build does not know; `attention` is
// the envelope as it was read; `context_residual` is the leftovers of that
// reading. All three are derived on every read and none is ever stored.
// ---------------------------------------------------------------------------

describe('the read names the context keys the envelope reading did not consume (T-0518)', () => {
  const DOMAIN = {
    berth: 'north',
    readings: [{ at: '2026-01-01T00:00:00Z', mm: 4 }],
  };

  function fullEnvelope(extra = {}) {
    return {
      kind: ATTENTION_KIND,
      source_label: 'The North Yard Relay',
      category: 'informational',
      why: 'a reason',
      what_changed: 'a change',
      recommendation: 'a suggestion',
      confidence: 'high',
      uncertainty: ['one'],
      limitations: ['two'],
      responses: ['note'],
      ...extra,
    };
  }

  it('a declared envelope leaves its domain keys residual and nothing else', () => {
    const backlog = makeRoot();
    acceptItem(backlog, item({ context: fullEnvelope(DOMAIN) }));
    const record = only(backlog);
    assert.deepStrictEqual(record.context_residual, ['berth', 'readings']);
    // Nothing was taken OUT: this is a list of NAMES beside a context that
    // still holds every key it arrived with, in the order it arrived in.
    assert.deepStrictEqual(Object.keys(record.context), Object.keys(fullEnvelope(DOMAIN)));
    assert.strictEqual(record.context.why, 'a reason');
    assert.strictEqual(record.raw.context.why, 'a reason');
  });

  it('the subtraction is ATTENTION_CONTEXT_KEYS itself, derived here rather than restated', () => {
    // Derived from the exported list, so a key ADDED to that list changes what
    // this expects without an edit here — and without an edit in the client,
    // which holds no copy of it at all.
    const backlog = makeRoot();
    for (const payload of [
      require('./fixtures/attention-fixture-market.js').buildFullEnvelopeItem(),
      require('./fixtures/attention-fixture-project.js').buildSparseEnvelopeItem(),
    ]) {
      acceptItem(backlog, payload);
    }
    const { items } = readItems(backlog);
    assert.strictEqual(items.length, 2);
    for (const record of items) {
      assert.deepStrictEqual(
        record.context_residual,
        Object.keys(record.context).filter((key) => !ATTENTION_CONTEXT_KEYS.includes(key)),
        `${record.producer}: the residual is not the context minus the convention's own keys`
      );
      assert.ok(record.context_residual.length > 0, `${record.producer}: a fixture with domain keys read none`);
      for (const key of ATTENTION_CONTEXT_KEYS) {
        assert.ok(!record.context_residual.includes(key), `${record.producer}: \`${key}\` was read twice`);
      }
    }
  });

  it('an item that declared NO envelope has its whole context residual, key for key', () => {
    // The point of this one: `category` here is a producer's OWN field, which
    // briefboard never read. Subtracting the convention's names from a context
    // that was never read as an envelope would hide it.
    const backlog = makeRoot();
    const context = { category: 'a producer word', why: 'its own reason', berth: 'north' };
    acceptItem(backlog, item({ context }));
    const record = only(backlog);
    assert.strictEqual(record.attention.declared, false);
    assert.deepStrictEqual(record.context_residual, ['category', 'why', 'berth']);
  });

  it('an absent or empty context reads an empty list, never a missing field', () => {
    for (const over of [{}, { context: {} }]) {
      const backlog = makeRoot();
      acceptItem(backlog, item(over));
      const record = only(backlog);
      assert.ok(Array.isArray(record.context_residual), `${JSON.stringify(over)} produced no list at all`);
      assert.deepStrictEqual(record.context_residual, []);
    }
    // Every other shape cannot reach a store through the boundary at all, which
    // is why the reading only has to survive these two and a hand-edit.
    for (const context of ['not an object', 7, [], null]) {
      const backlog = makeRoot();
      assert.throws(() => acceptItem(backlog, item({ context })), /context must be a JSON object/);
    }
  });

  it('it is computed on every read and never written to the store', () => {
    const backlog = makeRoot();
    acceptItem(backlog, item({ context: fullEnvelope(DOMAIN) }));
    const itemsFile = fs.readFileSync(path.join(path.dirname(backlog), 'items.md'), 'utf8');
    assert.ok(!itemsFile.includes('context_residual'), 'the derived reading was written into the store');
    // And it is stable: two reads of one unchanged file agree.
    assert.deepStrictEqual(only(backlog).context_residual, ['berth', 'readings']);
  });
});

// ---------------------------------------------------------------------------
// The two fixtures, through the unchanged boundary.
// ---------------------------------------------------------------------------

describe('the two attention fixtures differ in shape, not in strings (T-0509)', () => {
  const FULL = './fixtures/attention-fixture-market.js';
  const SPARSE = './fixtures/attention-fixture-project.js';

  it('one fills every envelope key; the other declares one and fills two', () => {
    const full = require(FULL).buildFullEnvelopeItem().context;
    const sparse = require(SPARSE).buildSparseEnvelopeItem().context;
    for (const key of ATTENTION_CONTEXT_KEYS) {
      assert.ok(Object.hasOwn(full, key), `the full fixture omits \`${key}\``);
    }
    assert.deepStrictEqual(
      ATTENTION_CONTEXT_KEYS.filter((key) => !Object.hasOwn(sparse, key)),
      ['source_label', 'why', 'what_changed', 'confidence', 'limitations', 'responses'],
      'the sparse fixture no longer omits what it exists to omit'
    );
    assert.strictEqual(sparse.recommendation, null, 'the sparse fixture must send a real null, not an absence');
    assert.strictEqual(sparse.uncertainty, null, 'the sparse fixture must send a real null, not an absence');
  });

  it('their categories derive two different groups', () => {
    assert.strictEqual(attentionGroup(require(FULL).buildFullEnvelopeItem().context.category), 'NEEDS_DECISION');
    assert.strictEqual(attentionGroup(require(SPARSE).buildSparseEnvelopeItem().context.category), 'WORTH_REVIEWING');
  });

  it('one carries flat numeric positions and an instant; the other nested owners and an interval', () => {
    const full = require(FULL).buildFullEnvelopeItem().context;
    const sparse = require(SPARSE).buildSparseEnvelopeItem().context;
    const own = (context) => Object.keys(context).filter((k) => !ATTENTION_CONTEXT_KEYS.includes(k));
    const flatNumbers = own(full).flatMap((k) =>
      Array.isArray(full[k]) ? full[k].flatMap((row) => Object.values(row)) : [full[k]]
    );
    assert.ok(flatNumbers.filter((v) => typeof v === 'number').length >= 4, 'the full fixture carries no numeric positions');
    const nested = own(sparse).flatMap((k) => (Array.isArray(sparse[k]) ? sparse[k] : []));
    assert.ok(nested.length > 0 && nested.every((row) => Object.values(row).some(Array.isArray)), 'the sparse fixture is not nested');
    // One instant against two ends of an interval.
    const instants = (context) => own(context).filter((k) => typeof context[k] === 'string' && context[k].endsWith('Z'));
    assert.strictEqual(instants(full).length, 1);
    assert.strictEqual(instants(sparse).length, 2);
  });

  it('one has few evidence entries of known classes; the other several, including a type this build cannot class', () => {
    const { UNKNOWN_EVIDENCE_CLASS } = require('../server/parser.js');
    const full = require(FULL).buildFullEnvelopeItem();
    const sparse = require(SPARSE).buildSparseEnvelopeItem();
    assert.ok(sparse.evidence.length > full.evidence.length, 'the sparse fixture does not carry more evidence');
    const backlog = makeRoot();
    acceptItem(backlog, full);
    acceptItem(backlog, sparse);
    const [storedFull, storedSparse] = readItems(backlog).items;
    assert.strictEqual(new Set(storedFull.evidence.map((e) => e.class)).size, storedFull.evidence.length, 'the classes are not mixed');
    assert.ok(!storedFull.evidence.some((e) => e.class === UNKNOWN_EVIDENCE_CLASS), 'the full fixture uses an unknown type');
    assert.ok(storedSparse.evidence.some((e) => e.class === UNKNOWN_EVIDENCE_CLASS), 'the sparse fixture uses no unknown type');
  });

  it('both go through the unchanged POST /api/item and read back with their groups', async () => {
    const { server, backlog } = await setup();
    const { submitItem } = await import(`file://${PRODUCER.replace(/\\/g, '/')}`);
    for (const payload of [require(FULL).buildFullEnvelopeItem(), require(SPARSE).buildSparseEnvelopeItem()]) {
      const { status, body } = await submitItem(server.baseUrl, payload, { timeoutMs: DEFAULT_FETCH_TIMEOUT_MS });
      assert.strictEqual(status, 201, JSON.stringify(body));
    }
    const { items } = readItems(backlog);
    assert.deepStrictEqual(items.map((i) => [i.attention.declared, i.attention.group]), [
      [true, 'NEEDS_DECISION'],
      [true, 'WORTH_REVIEWING'],
    ]);
    // Intact: what came back is what was sent, key order included.
    assert.strictEqual(JSON.stringify(items[0].raw), JSON.stringify(require(FULL).buildFullEnvelopeItem()));
    assert.strictEqual(JSON.stringify(items[1].raw), JSON.stringify(require(SPARSE).buildSparseEnvelopeItem()));
    // The sparse one's two nulls, read as absent.
    assert.strictEqual(items[1].attention.recommendation, '');
    assert.deepStrictEqual(items[1].attention.uncertainty, []);
  });
});
