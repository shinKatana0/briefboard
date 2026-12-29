# BriefBoard external item contract

## What this is

BriefBoard accepts structured information about work that happened outside
it — a build, a monitoring alert, a person's note — through one HTTP
endpoint: `POST /api/item`. Anything accepted this way is an **item**, not a
task: accepting one creates no task and moves no task's status.

This document is the contract a program outside this repository writes
against. It describes what BriefBoard accepts. It does not describe who
might send it, and it names no other system.

The endpoint is loopback-only (`127.0.0.1`), like every other write BriefBoard
answers. A request is sent from the same machine BriefBoard is running on, to
that machine's own loopback address.

## The schema

The wire format is `schema_version: 1`, defined at
[`server/item-schema.v1.json`](../server/item-schema.v1.json) — the file this
build actually reads at load to enforce field names, so its version is the one
really enforced rather than a description of it.

### Top-level fields

| field | type | required | notes |
|---|---|---|---|
| `schema_version` | number | yes | Must be exactly `1`. A version this build does not understand is refused — see "Compatibility promise" below. |
| `producer` | string | yes | Who the submission claims to be from. Read from the payload, never inferred from the connection. A string, not a registration: there is no producer catalogue and no enrolment step. |
| `item_id` | string | yes | The producer's own id for this item. BriefBoard does not allocate it and does not interpret it. Identity for delivery purposes is the PAIR `(producer, item_id)`, never `item_id` alone — see "Delivery semantics" below. |
| `statement` | string | yes | What happened, in the producer's words. Untrusted text: stored as given, never executed, resolved or trusted. |
| `evidence` | array | no | Zero or more typed references to something that exists. See "Evidence types and trust classes" below. |
| `context` | object | no | Free-form producer context. Carried and never interpreted. |

Every string field above must be non-empty. A field that is present but blank
is refused as `empty-field` (see "Refusal reasons" below).

### Evidence entry fields

Each entry of `evidence` is itself an object:

| field | type | required | notes |
|---|---|---|---|
| `type` | string | yes | What kind of thing `ref` points at. See "Evidence types and trust classes" — a type this build does not recognise is stored and reads as `UNKNOWN`, and is never refused for being unrecognised. |
| `ref` | string | yes | The reference itself, in whatever form the type implies. Never dereferenced by BriefBoard. |
| `at` | string | no | The point the reference is read at, when the type has one (a commit, for an `artifact`). |

There is deliberately no `class` field here. See the next section.

## Evidence types and trust classes

Every evidence entry carries a trust class, and the class comes from its
`type` alone. The class is DERIVED by BriefBoard and is never read from the
payload: there is no writable class field, and a `class` a producer sends
anyway is carried as an unrecognised field and changes nothing about what is
read back.

| evidence `type` | class |
|---|---|
| `report` | REPORTED |
| `user` | REPORTED |
| `session` | OBSERVED |
| `git` | OBSERVED |
| `artifact` | OBSERVED |
| `ai` | AI_INFERRED |

A `type` this build does not recognise reads as `UNKNOWN`, and an `UNKNOWN`
reference is never treated as observed.

## The attention envelope (a presentation convention)

Some producers say more than *what happened*: they say what kind of attention
it wants, why, what they would do about it, and what they cannot see. BriefBoard
reads that when a producer declares it, and presents it — grouped, and with the
producer's own words beside it.

**This is a presentation convention, not a validation.** Nothing in this section
is part of the schema, and the boundary performs none of it:

- **It is entirely optional and changes no requirement.** An item without it is
  accepted exactly as before, `schema_version` is still `1`, and no producer has
  to change a line.
- **It is read only when `context.kind` is `"attention-item"`.** Without that
  declaration `context` is carried and never interpreted, exactly as the table
  above says — so a producer already using `category`, `why` or `confidence` for
  a meaning of its own is unaffected.
- **Nothing in it is validated, refused, or required.** A key of the wrong type,
  a `null`, a value BriefBoard has never heard of: all are stored, and every key
  is still carried verbatim and readable back. What BriefBoard cannot read it
  simply does not read — it never becomes a refusal.
- **The group is DERIVED from the category by BriefBoard and is never read from
  the payload.** There is no writable group field, and an unrecognised category
  reads as `UNCATEGORISED` — never as something more urgent than the producer
  said.
- **`source_label` is what a producer calls itself in front of a person, and
  BriefBoard derives nothing when it is absent.** It is optional and additive:
  a producer that omits it is presented exactly as it is today, with its
  `producer` string shown verbatim — not title-cased, not de-hyphenated, not
  shortened into something friendlier. There is no producer catalogue, no
  per-producer configuration and no table of friendly names anywhere in
  BriefBoard: the label is a string carried on one item, and it says nothing
  about any other item from the same producer. No producer has to change a line
  for this.
- **`confidence` is carried verbatim, of whatever type, and is never
  converted.** A string stays that string; a number is shown as the number it
  is. BriefBoard does not scale it, bucket it, colour it or sort by it: it is
  the producer's self-report, and nothing here calibrates it.
- **A declared `responses` list says what the producer will act on. It grants
  no authority and withholds none.** BriefBoard offers its own three recordable
  decision types (`approve`, `reject`, `note`) regardless of what a producer
  declared, because a producer that declared only `approve` would otherwise be
  shaping a person's options toward approval.
- **A decision recorded about an item names it as `item:<item_id>`** — the
  producer's own id, bare. See "Recording a decision about an item" below.

### Envelope keys

Every key below lives inside `context`, beside whatever else the producer puts
there. None is required, and none is refused.

| key | type | required | notes |
|---|---|---|---|
| `kind` | string | no | The declaration itself. The envelope is read only when this is exactly `"attention-item"`. |
| `source_label` | string | no | What to call this source in front of a person — `"Tidewater Survey Network"` for a producer that calls itself `tidewater-survey-net`. Absent, `null`, empty or of another type reads as absent, and the `producer` string is shown verbatim instead. |
| `category` | string | no | What kind of attention this wants. The group is derived from it; an unrecognised value is stored and read back, and groups as `UNCATEGORISED`. |
| `why` | string | no | Why this is worth a person's attention, in the producer's words. |
| `what_changed` | string | no | What is different since the last time, if the producer tracks that. |
| `recommendation` | string | no | What the producer would do. It is shown as the producer's suggestion and is never acted on. `null` reads as absent. |
| `confidence` | any | no | The producer's own self-report — `"high"`, `"medium"`, `0.82`. Carried verbatim and never converted. |
| `uncertainty` | array of strings | no | What the producer does not know. `null` reads as absent. |
| `limitations` | array of strings | no | What this producer cannot see at all. Kept separate from `uncertainty`: they are different statements. |
| `responses` | array of strings | no | What the producer will act on. Shown, and never a restriction on what a person may record. |

### Categories and groups

| `category` | group |
|---|---|
| `needs-decision` | NEEDS_DECISION |
| `worth-reviewing` | WORTH_REVIEWING |
| `informational` | INFORMATIONAL |
| `suppressed` | SUPPRESSED |

The spellings are hyphenated. `worth_reviewing` is not a second accepted form:
it reads as `UNCATEGORISED`, visibly, rather than being folded into a group the
producer did not name. Any other value — and an absent or non-string one —
reads as `UNCATEGORISED` too.

### Recording a decision about an item

A person's decision about an item is recorded against the item's own id:

```
node tools/task.mjs decision-record --subject item:build-2026-09-02-4471 \
  --actor "who decided" --type approve --reason "..."
```

The three types are BriefBoard's own and do not depend on what a producer
declared in `responses`. The actor is given and never inferred: a decision that
names nobody is refused and nothing is written.

## Refusal reasons

A submission BriefBoard cannot store is refused with an HTTP status and a
JSON body carrying `error` (a sentence, for a person reading a log) and
`reason` (a stable code, for a producer to branch on). Nothing is ever
partially written: a refused submission leaves the store exactly as it was
before the request arrived.

| `reason` | HTTP status | when |
|---|---|---|
| `malformed-payload` | 400 | the body could not be read as JSON, or was valid JSON that is not an object (an array, a bare string, a number, `null`) |
| `too-large` | 413 | the body passed BriefBoard's one size cap. The connection is closed after this answer (`Connection: close`) rather than kept alive. |
| `unknown-schema-version` | 400 | `schema_version` is missing, or names a version this build does not understand. Checked before every other field, because a payload written against an unrecognised version may disagree about all of them. |
| `missing-field` | 400 | a required field is absent |
| `empty-field` | 400 | a required field is present but blank |
| `wrong-type` | 400 | a field is present with a type the contract does not allow (`null` included) |

What merely *looks* hostile — a script tag, a path-shaped string, a reference
to something that does not exist — is not refused for looking that way.
BriefBoard neither executes nor resolves any of it; it is stored as data,
exactly as sent.

## Delivery semantics: replay, duplicate, revision

Identity for delivery purposes is the pair **`(producer, item_id)`**, never
`item_id` alone — the id is the producer's own, and there is no catalogue
behind `producer` that would make one collision more meaningful than another.

- **An identical redelivery is idempotent.** Submitting the same
  `(producer, item_id)` pair again, with content structurally equal to
  something already stored, answers **200**, with `duplicate: true` and the
  **first** delivery's `received` timestamp, and writes nothing. Equality is
  structural: key order is not content, an unrecognised field is.
- **The same pair with different content is a new revision.** BriefBoard
  answers **201**, appends the new content, and never rewrites what is
  already stored — the earlier revision stays byte-for-byte and stays
  readable.
- **BriefBoard orders by what it received, never by what a producer
  claims.** There is no sequence number or timestamp a producer supplies
  that BriefBoard treats as authoritative. "Current" is the latest revision
  by file order, which is accept order.
- A redelivery matching an OLDER, superseded revision is a duplicate of
  *that* revision — not a fresh one, and not treated as a "stale update."

A producer that cannot tell whether a request landed before its connection
died should resend the exact same payload: the `200` / `duplicate: true`
answer, naming the first delivery's `received`, is how it learns the earlier
attempt already succeeded.

## Compatibility promise

- **An unknown field inside a known `schema_version` is preserved and
  ignored.** Storage keeps the payload verbatim, so a field this build
  cannot read is not lost by a write that did not recognise it.
- **An unknown `schema_version` is refused, never guessed.** BriefBoard does
  not attempt to interpret a version it does not understand as if it were
  one it does.
- **What to do when refused for an unknown version:** the refusal names
  every `schema_version` this build understands. A producer should resubmit
  written against one of the versions named there, or hold the item until it
  can — resending the same unrecognised version is not expected to produce a
  different answer.

## Worked examples

Each example below is complete and valid on its own. `POST` it as the JSON
body of a request to `/api/item` with `Content-Type: application/json`, and
BriefBoard answers `201`.

### Example: a monitoring-shaped submission

```json
{
  "schema_version": 1,
  "producer": "example-alert-relay",
  "item_id": "alert-2026-09-02-0001",
  "statement": "error rate on the ingest queue crossed its threshold",
  "evidence": [
    { "type": "session", "ref": "run-88213" },
    { "type": "ai", "ref": "audit/ingest-alert-88213.json" },
    { "type": "report", "ref": "on-call note: seen before, self-resolved last time" }
  ],
  "context": {
    "observed_at": "2026-09-02T03:14:07Z",
    "window_seconds": 30,
    "metric": "error_rate",
    "threshold": 0.05,
    "value": 0.11
  }
}
```

### Example: a build-shaped submission

```json
{
  "schema_version": 1,
  "producer": "example-build-relay",
  "item_id": "build-2026-09-02-4471",
  "statement": "nightly build finished with two failing tests",
  "evidence": [
    { "type": "artifact", "ref": "build log: exit code 1, 2 of 480 tests failed", "at": "a1b2c3d" },
    { "type": "git", "ref": "a1b2c3d..e4f5a6b" }
  ],
  "context": {
    "started_at": "2026-09-02T01:00:00Z",
    "finished_at": "2026-09-02T01:47:12Z",
    "exit_code": 1,
    "test_total": 480,
    "test_fail": 2
  },
  "build_number": 4471
}
```

`build_number` above is not a field this contract defines. It is exactly the
case the compatibility promise names: BriefBoard stores it, ignores it, and
it is readable back unchanged rather than being dropped or rejected.

### Example: a submission carrying an attention envelope

```json
{
  "schema_version": 1,
  "producer": "example-watch-relay",
  "item_id": "watch-2026-09-03-0007",
  "statement": "the overnight reconciliation left two accounts unmatched",
  "evidence": [
    { "type": "report", "ref": "reconciliation summary, run 0007" },
    { "type": "ai", "ref": "audit/watch-0007-notes.json" }
  ],
  "context": {
    "kind": "attention-item",
    "source_label": "Overnight Reconciliation Watch",
    "category": "needs-decision",
    "why": "the two unmatched accounts are above the threshold this run is checked against",
    "what_changed": "both matched cleanly on the previous run",
    "recommendation": "hold the batch until someone has looked at the two",
    "confidence": "medium",
    "uncertainty": ["one of the two may be a timing difference that clears by itself"],
    "limitations": ["this producer sees the summary only, never the underlying entries"],
    "responses": ["approve", "reject", "note"],
    "batch_label": "overnight-0007"
  }
}
```

The envelope above changes nothing about how the item is accepted: the same
`201`, the same store, the same verbatim `context`. `batch_label` is the
producer's own key and is carried beside the envelope, uninterpreted. What the
envelope buys is how BriefBoard presents the item afterwards.

`source_label` is the one key above that is purely about presentation. Drop it
and the same item is accepted and presented exactly as it is now, under
`example-watch-relay` — the producer string, verbatim.

## What a successful answer looks like

```json
{
  "ok": true,
  "duplicate": false,
  "schema_version": 1,
  "producer": "example-build-relay",
  "item_id": "build-2026-09-02-4471",
  "received": "2026-09-02 03:15:02",
  "evidence": [
    { "type": "artifact", "class": "OBSERVED" },
    { "type": "git", "class": "OBSERVED" }
  ]
}
```

`class` is always the class BriefBoard derived from the `type`, never one a
producer sent — see "Evidence types and trust classes" above. `duplicate:
false` and `201` go together, the same way `duplicate: true` and `200` do —
see "Delivery semantics" above.

## What a refusal looks like

```json
{
  "error": "schema_version 2 is not understood by this build; it understands 1",
  "reason": "unknown-schema-version"
}
```

## Reading the store back

`GET /api/item` answers every stored item, and `GET /api/decision` every
recorded decision. Both are loopback-only and read-only, like the submission
endpoint, and neither takes a body.

A store that has **never been written** is not an error. A project that has
received no item has no `doc/items.md`, and the read answers `200` with an
empty list — so a BriefBoard used only as a task board never reports a problem
it does not have.

### Read failure reasons

A store that **exists and cannot be read** is a different thing, and it is
stated rather than left to look like an empty store. The answer carries the
same two keys a refusal does: `error`, a sentence for a person reading a log,
and `reason`, a stable code.

| `reason` | HTTP status | when |
|---|---|---|
| `store-unreadable` | 500 | the store file is there and BriefBoard could not read it — a directory in its place, a permission error, a file held by another process, a device error. The errno is named in `error`, never in `reason`: branching on it would mean a rule per operating system. |

This code is deliberately **not** in the "Refusal reasons" table above, and the
two sets never overlap. Those name something a producer sent and can repair;
this one names something on the machine BriefBoard is running on, which no
producer can fix and which no submission caused.

```json
{
  "error": "items.md exists but could not be read (EACCES); the board cannot say what is in it",
  "reason": "store-unreadable"
}
```
