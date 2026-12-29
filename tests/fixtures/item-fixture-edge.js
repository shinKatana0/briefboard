'use strict';

// The THIRD fixture, added by Track B, B-09 (T-0493) as an adversarial check
// on B-03's (T-0487) domain-agnosticism claim. See doc/track/TRACK-B.md, B-03
// and B-09, and this card's ### Refinement 2026-09-02: "a third fixture that
// merely picks new nouns proves nothing" — so this one differs from BOTH
// existing fixtures (tests/fixtures/item-fixture-signal.js,
// tests/fixtures/item-fixture-run.js) on axes NEITHER of them uses, rather
// than on domain vocabulary alone:
//
//   - ZERO evidence entries (both existing fixtures carry evidence: many
//     small ones, or a few large ones; this one carries none at all — the
//     field is optional per server/item-schema.v1.json and this exercises
//     that the boundary really treats it as optional rather than merely
//     documenting it as such);
//   - a DEEPLY NESTED context (six levels: region -> site -> rack -> shelf ->
//     slot -> sensor) rather than either fixture's flat one;
//   - an item_id carrying a COLON and a NON-ASCII character (a Latin letter
//     with a diacritic and an emoji outside the BMP), which is a shape the
//     schema imposes no restriction against (item_id is `minLength: 1`, no
//     pattern) but that neither existing fixture happens to exercise;
//   - a statement sized to sit just under server/server.js's MAX_BODY_BYTES
//     (16 * 1024 = 16384 bytes) — the whole payload lands within 40 bytes of
//     the cap, well inside "accepted" territory but far closer to the edge
//     than either existing fixture's short statement.
//
// If accepting this fixture needs ANY change to server/item-schema.v1.json or
// server/items.js, domain agnosticism was fitted to the two existing
// examples and not actually proved — see tests/item-adversarial-fixture.test.js,
// which submits this fixture unmodified and checks it against B-03's own
// derived vocabulary check (tests/item-neutrality.test.js) without editing
// that check.

const { SCHEMA_VERSION } = require('../../server/items.js');

// server/server.js: `const MAX_BODY_BYTES = 16 * 1024;` — restated here
// because the route does not export it. If that constant changes, this
// fixture's margin below moves with it; the fixture only needs to stay under
// the cap, and 33 bytes of headroom is not a promise this file makes about
// exactly where the edge sits.
const MAX_BODY_BYTES = 16 * 1024;

function buildEdgeItem(overrides = {}) {
  const withoutStatement = {
    schema_version: SCHEMA_VERSION,
    producer: 'harborlight-outpost-relay',
    // Colon-bearing and non-ASCII: a Latin small letter A with grave accent
    // (à) and an emoji outside the Basic Multilingual Plane (rocket,
    // \u{1F680}) — surrogate-pair territory in a UTF-16 host.
    item_id: 'edge:2026-09-02:oàtpøst-\u{1F680}',
    statement: '',
    // Deeply nested, unlike either existing fixture's flat context. No key
    // here is a contract key, so it all becomes domain vocabulary for the
    // leak check the same way the other two fixtures' context does.
    context: {
      region: {
        site: {
          rack: {
            shelf: {
              slot: {
                sensor: {
                  reading: 'nominal',
                  tags: ['outpost', 'unattended'],
                },
              },
            },
          },
        },
      },
    },
    // Zero evidence entries — the field is optional and this exercises that
    // fact rather than merely asserting it.
    evidence: [],
  };
  const budget = MAX_BODY_BYTES - Buffer.byteLength(JSON.stringify(withoutStatement), 'utf8') - 33;
  withoutStatement.statement =
    'signal lost from an unattended relay; last known state attached, no further evidence available ' +
    'x'.repeat(Math.max(0, budget - 100));
  return { ...withoutStatement, ...overrides };
}

module.exports = { buildEdgeItem, MAX_BODY_BYTES };
