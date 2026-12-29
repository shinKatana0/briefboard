'use strict';

// A structurally different producer fixture for Track B, B-03 (T-0487).
//
// Shape: a PROJECT/RUN domain — briefboard's own, chosen deliberately (see
// this card's ### Refinement 2026-09-02): if the item contract were shaped
// around anything, it would be shaped around this. So the field names below
// are written as a stranger to briefboard would write them (exit_code,
// test_total, diff_ref), not as briefboard names the same ideas internally
// (tools/task.mjs, server/parser.js). A bounded run, few large evidence
// entries, an exit code, test counts, a diff and a review — and no notion of
// an observation or a signal.
//
// tests/item-neutrality.test.js derives its vocabulary check from this
// payload; nothing here needs to be kept in sync with that file by hand.

const { SCHEMA_VERSION } = require('../../server/items.js');

// A few large entries, the opposite cardinality of the signal fixture's many
// small ones. `ref` here carries real bulk (a log excerpt, a diff), not a
// short label.
function bigRef(label, repeats) {
  return `${label}: ${'x'.repeat(repeats)}`;
}

function buildRunItem(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    producer: 'foundry-ci-relay',
    item_id: 'run-2026-09-02-88b1',
    statement: 'nightly integration run finished with failing suites',
    context: {
      // A BOUNDED INTERVAL — a start and an end. Contrast with the signal
      // fixture's single observed_at instant.
      run_started_at: '2026-09-02T01:00:00Z',
      run_finished_at: '2026-09-02T01:47:12Z',
      exit_code: 1,
      test_total: 4011,
      test_pass: 4007,
      test_fail: 4,
      diff_ref: 'a1b2c3d..e4f5a6b',
      review: {
        verdict: 'changes-requested',
        reviewer: 'night-shift',
      },
    },
    evidence: [
      { type: 'artifact', ref: bigRef('build log excerpt', 900), at: 'a1b2c3d4e5f6' },
      { type: 'git', ref: bigRef('diff excerpt', 900), at: 'a1b2c3d4e5f6' },
    ],
    ...overrides,
  };
}

module.exports = { buildRunItem };
