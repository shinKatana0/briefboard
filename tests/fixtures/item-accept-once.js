'use strict';

// A single acceptItem() call, run in its own OS process (Track B, B-06,
// T-0490). Used only to produce REAL concurrency for the delivery-semantics
// tests: several of these spawned at once against the same backlog path race
// each other through the actual `withFileLock()` the store uses, which calling
// acceptItem() twice in a row from one process cannot exercise at all.
//
// Deliberately a plain CommonJS script and not an HTTP round trip: the subject
// under test is the store's own lock and duplicate/revision logic in
// server/items.js, not the transport in front of it — that half already has a
// real-process test of its own via tests/fixtures/item-producer.mjs.
//
// argv: [backlogPath, itemJson]. Prints exactly one line of JSON to stdout:
// either the acceptItem() answer, or { ok: false, message, reason, httpStatus }
// for a thrown refusal, so a parent process never has to guess which happened.

const path = require('path');

const { acceptItem } = require(path.join(__dirname, '..', '..', 'server', 'items.js'));

const [, , backlogPath, itemJson] = process.argv;

try {
  const item = JSON.parse(itemJson);
  const result = acceptItem(backlogPath, item);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (e) {
  process.stdout.write(
    `${JSON.stringify({ ok: false, message: e && e.message, reason: e && e.reason, httpStatus: e && e.httpStatus })}\n`
  );
}
