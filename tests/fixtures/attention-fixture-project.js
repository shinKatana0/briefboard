'use strict';

// The other end of the attention envelope for T-0509, and the one that matters:
// a producer that DECLARES the envelope and then says almost nothing inside it.
//
// Shape: `kind` and `category` and nothing else the read path knows —
// `source_label`, `why`, `what_changed`, `confidence`, `limitations` and
// `responses` are ABSENT, while `recommendation` and `uncertainty` are `null`.
// The absent `source_label` is the point of it (T-0515): this producer never
// says what to call it, so a person sees `longmoor-restoration-office`
// verbatim. Both of those nulls are what a
// real producer sends rather than a hypothetical, and they must read as absent
// (`''`, `[]`) and draw nothing, never as an empty line or an empty list.
//
// It differs from attention-fixture-market.js in SHAPE, not in strings: that one
// fills every key, this one fills two; that one carries flat numeric positions
// and a single instant, this one carries nested phases with owners and a bounded
// interval; that one has few evidence entries of known types, this one has
// several including a type this build does not know, which must read as UNKNOWN
// rather than be refused.
//
// The domain here is a building-restoration programme. Its vocabulary is checked
// against the schema and server/items.js by tests/item-neutrality.test.js, which
// derives the terms from this payload rather than being told them.

const { SCHEMA_VERSION } = require('../../server/items.js');

function buildSparseEnvelopeItem(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: 'longmoor-restoration-office',
    item_id: 'rst-phase-2026-04',
    statement: 'the second restoration phase closed with two of its four handovers unsigned',
    context: {
      kind: 'attention-item',
      category: 'worth-reviewing',
      // Sent as null by a real producer, and absent as far as the reading is
      // concerned. Neither key is omitted here: the point of the fixture is the
      // null itself, which a merely-absent key would not exercise.
      recommendation: null,
      uncertainty: null,
      // Domain: NESTED phases with owners, and a BOUNDED INTERVAL. Contrast with
      // the other fixture's flat positions and single instant.
      season_opened_at: '2026-04-01T00:00:00Z',
      season_closed_at: '2026-06-30T23:59:59Z',
      phases: [
        {
          phase: 'stonework',
          steward: 'east elevation crew',
          handovers: [
            { handover: 'coping course', signed: true },
            { handover: 'parapet bedding', signed: false },
          ],
        },
        {
          phase: 'glazing',
          steward: 'north aisle crew',
          handovers: [
            { handover: 'tracery cleaning', signed: true },
            { handover: 'leadwork', signed: false },
          ],
        },
      ],
    },
    // SEVERAL entries, and `condition-survey` is a type this build has no class
    // for: it reads as UNKNOWN and is not refused, which is the same rule the
    // contract already applies to an unrecognised evidence type.
    evidence: [
      { type: 'report', ref: 'phase close-out, 2026-06-30' },
      { type: 'artifact', ref: 'handover register, rows 41-44' },
      { type: 'condition-survey', ref: 'east elevation, bay 3' },
      { type: 'condition-survey', ref: 'north aisle, bay 7' },
      { type: 'user', ref: 'site steward, verbal at the closing walk' },
    ],
    ...overrides,
  };
}

module.exports = { buildSparseEnvelopeItem };
