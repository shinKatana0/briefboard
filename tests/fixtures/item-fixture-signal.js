'use strict';

// A structurally different producer fixture for Track B, B-03 (T-0487).
//
// Shape: an OBSERVATION/SIGNAL domain. A point in time, many small evidence
// entries, numeric readings, a derived recommendation — and no notion of a
// repository, a branch or a test. This is the shape the specification asks
// for as the first of the two structurally different producers; see
// doc/track/TRACK-B.md, section B-03, and this card's own description for why
// two fixtures that differ only in their strings would prove nothing.
//
// The domain vocabulary below (observed_at, window_seconds, readings, metric,
// magnitude, sample_unit, recommendation, confidence) is deliberately not the
// board's own words. tests/item-neutrality.test.js derives its check terms
// from this payload rather than being told them, so nothing here needs to be
// kept in sync with that file by hand.

const { SCHEMA_VERSION } = require('../../server/items.js');

const READING_COUNT = 20; // many small entries — an order of magnitude above the run fixture's few large ones

function buildSignalItem(overrides = {}) {
  const evidence = [];
  for (let i = 0; i < READING_COUNT; i++) {
    // Small on purpose: a short ref each, nothing like the run fixture's
    // large log/diff text. Mixed types so the evidence carries mixed classes,
    // same as the specification's description asks for.
    const type = ['report', 'session', 'ai', 'telemetry-relay'][i % 4];
    evidence.push({ type, ref: `reading-${String(i).padStart(3, '0')}` });
  }

  return {
    schema_version: SCHEMA_VERSION,
    producer: 'meridian-signal-relay',
    item_id: 'sig-2026-09-02-0417',
    statement: 'read rate on channel 7 crossed the alert threshold',
    context: {
      // A POINT IN TIME — one instant, not an interval. Contrast with the run
      // fixture's run_started_at / run_finished_at pair.
      observed_at: '2026-09-02T03:14:07Z',
      window_seconds: 30,
      readings: [
        { metric: 'read_rate', magnitude: 812.4, sample_unit: 'req/s' },
        { metric: 'error_ratio', magnitude: 0.043, sample_unit: 'ratio' },
        { metric: 'latency_p99', magnitude: 214.7, sample_unit: 'ms' },
      ],
      recommendation: 'throttle-then-page',
      confidence: 0.82,
    },
    evidence,
    ...overrides,
  };
}

module.exports = { buildSignalItem, READING_COUNT };
