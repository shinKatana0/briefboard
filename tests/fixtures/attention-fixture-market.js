'use strict';

// An attention-envelope fixture for T-0509, built the way the two B-03 fixtures
// (item-fixture-signal.js, item-fixture-run.js) already are.
//
// Shape: a FULLY-POPULATED envelope. Every key the read path knows is present
// and carries a value — a source label, a category the group table recognises,
// a reason, a change, a recommendation, a confidence, two separate lists, and
// all three responses. It is the counterpart of attention-fixture-project.js, which
// declares the envelope and then says almost nothing inside it; between them
// they cover both ends of what a real producer sends, and the same generic code
// has to draw either.
//
// The envelope keys below are the convention's, not this fixture's domain
// (server/items.js, ATTENTION_CONTEXT_KEYS). Everything else in `context` is
// domain vocabulary — a geodetic survey: numeric positions and one instant.
// tests/item-neutrality.test.js derives its check terms from this payload
// rather than being told them, so nothing here needs keeping in sync by hand.
//
// `confidence` is a STRING here on purpose: that is what arrives in practice,
// and the read path carries it verbatim rather than converting it to a score.

const { SCHEMA_VERSION } = require('../../server/items.js');

function buildFullEnvelopeItem(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: 'tidewater-survey-net',
    item_id: 'mkr-2026-09-03-0114',
    statement: 'three control markers drifted past the tolerance the network is adjusted against',
    context: {
      kind: 'attention-item',
      // What this producer calls itself for a person to read (T-0515). Its
      // counterpart fixture deliberately sends none, so the two between them
      // cover a labelled source and a bare producer string.
      source_label: 'Tidewater Survey Network',
      category: 'needs-decision',
      why: 'the drift exceeds what the adjustment absorbs, so every downstream fix inherits it',
      what_changed: 'two of the three markers moved for the first time since the network was set',
      recommendation: 'hold the adjustment and re-occupy the three markers before the next pass',
      confidence: 'high',
      uncertainty: [
        'the ground was saturated during the occupation and settlement cannot be separated from movement',
        'one marker was occupied once, so there is nothing to average against',
      ],
      limitations: [
        'the tolerance is the one the network was set with and nothing revalidates it',
        'no marker in this network has been checked against an independent frame',
        'occupation lengths differ, so the three readings are not equally weighted',
      ],
      responses: ['approve', 'reject', 'note'],
      // Domain: NUMERIC POSITIONS and ONE INSTANT. Contrast with the project
      // fixture's nested phases/owners and its bounded interval.
      occupied_at: '2026-09-03T01:14:00Z',
      markers: [
        { marker: 'NW-4', northing: 128.442, easting: -33.107, drift_mm: 41.2 },
        { marker: 'NW-9', northing: 131.008, easting: -30.664, drift_mm: 38.7 },
        { marker: 'SE-1', northing: 96.315, easting: -41.220, drift_mm: 12.4 },
      ],
      tolerance_mm: 25,
    },
    // FEW entries, MIXED classes: REPORTED, OBSERVED and AI_INFERRED, one each.
    evidence: [
      { type: 'report', ref: 'field sheet 2026-09-03, sheet 2 of 2' },
      { type: 'session', ref: 'occupation-114' },
      { type: 'ai', ref: 'adjustment/mkr-2026-09-03-0114.json' },
    ],
    ...overrides,
  };
}

module.exports = { buildFullEnvelopeItem };
