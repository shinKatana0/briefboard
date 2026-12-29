# Insights collection and local storage

Insights observes committed BriefBoard changes. It does not own task or
session state. A managed process exit records an execution outcome. Delivery
uses independently recorded task and integration decisions.

## Enrollment and data ownership

Collection starts disabled. In the intended checkout run
`node tools/task.mjs insights enable`. Use `insights status` to verify the
enrollment, local directory and collector health. `insights disable` stops new
live collection for this checkout. It keeps existing observations and the
project identity. An in-flight write may complete during disable.

Use `insights enable --project <existing-project-id>` from a moved checkout or
another checkout of the same ledger. Compare the project identity before
attaching a second checkout. Disable an old location before moving it if
possible. Path spellings which resolve to the same canonical directory share
an enrollment. New paths are independent until explicitly attached.

The store is under BriefBoard's owner data home in `insights-v1`. Keep
`BRIEFBOARD_HOME` outside checkout, build and temporary storage for durable
capture. Use an owner-controlled local filesystem with hard-link support.
The store refuses linked directory ancestors and publishes each record via
an exclusive link to a complete, synced staging file. It does not fall back
to an in-place write when that fails. Published records survive ordinary
process restarts. Machine-power-loss durability depends on the filesystem.

An enrollment index stores a hash of the canonical path. Observations use
opaque project and run identifiers, task IDs and fixed structured values.
They omit project paths, task titles, descriptions, prompts, output, the
process command and environment. Insights performs no network requests.

## Version 1 observations

Each event has a schema version, event ID, project ID, type, task ID, run ID
where applicable, occurrence and observation timestamps in UTC, a source
class and hashed source-record ID. Ingested fields are projected onto the
allowlist for the event type. A repeat using the same project, source
class, event type and source identity is deduplicated. An attempt with a
different recorded occurrence or payload for that identity is refused.
Reimporting an untimed historical task snapshot of the same state retains its
first observed occurrence. This exception does not change recorded timestamps
on historical run or task creation records.

| Boundary | Captured metadata | Coverage |
| --- | --- | --- |
| Committed task creation and brief additions | Task ID and event time | Shared CLI and HTTP backlog mutation path |
| Committed status transitions | Previous and new status | Records initial readiness, done, cancelled and reopening, plus other observed edges |
| Managed session spawn and exit | Kind, paired run ID, exit code and signal presence | Native process notifications observed by the running board |
| Committed criterion review row | Record and criterion numbers, verdict, reference count | The row records a criterion assessment. It supplies no overall verdict or evidence verification. |
| Explicit review dispatch | Successful launch marker | The review request was accepted and its managed session started. It supplies no verdict. |
| Explicit task approval or rejection | Decision type | CLI and HTTP share the decision ledger. The observation records the entry and omits its supplied actor and text. The entry does not authenticate a human identity. |
| Accepted task with verified branch reachability | Verification method | The task branch was reachable from a different named checkout branch at acceptance. A branch pointing to an unchanged tip also satisfies this test. It supplies no evidence of a task-specific merge or delivery timestamp. |
| Supported historical observations | Separate historical provenance | Historical task snapshots may contain current status without transition history |

Dispatch may write a temporary status and restore it if a session cannot
start. Transitions between in-progress and ready or review report generic
ledger changes in both directions. Actual execution starts are counted from
the separate managed run-start record. The explicit review dispatch records
an accepted request. A verdict requires an independent authoritative source.
An exit with code zero does not record
task completion or review acceptance. A forced task transition is still an
observed ledger change. This increment does not observe
failed pre-spawn admission, distinguish operator-requested cancellation from
external termination, reconstruct sessions missed while the board was down,
or infer successful integration from a task's status.

## Retention and reliability

Default retention is 365 days from ingestion. The default soft limit is
500 MiB, apportioned across 256 hash shards with at least 4 KiB charged per
record. The charge is an admission approximation. Actual filesystem
allocation and metadata overhead depend on the filesystem. At a shard
limit, ingestion purges validated expired records in that shard and refuses
new observations if it is still full. Distinct concurrent producers can
each have one write in flight beyond the soft limit. Existing records are
preserved. Readers report malformed files, unfinished staging, logical bytes,
and truncation of the bounded result.

The owner may set `retentionDays` (1–3650) and `maxBytes` (1 MiB–1 GiB)
in the store's `policy.json`. Use `node tools/task.mjs insights prune` to
apply retention across all shards. Unpublished staging files older than one
day may be removed. Source ledgers and evidence are outside this operation.
To remove all Insights data, disable each enrollment, stop the relevant
boards, and remove the confirmed `insights-v1` directory from the owner home.

Live collection is asynchronous and uses a finite process-local queue.
An unavailable store or rejected event does not undo core workflow changes.
The collector emits one bounded warning per producer process and exposes
process-local drop counts. A crash can lose queued observations. A fresh
process can read durable events and report the last known ingestion but
cannot reconstruct every missed observation from a prior process's queue.
Missing coverage must not be interpreted as a zero metric.

## Observe local Codex sessions with optional command hooks

Use an installed Codex version that supports local command hooks. From the
project root, with the accepted BriefBoard version and your private home:

```powershell
briefboard insights enroll
briefboard insights alias --name 'LŪNA'
briefboard insights status
```

Review [the hook configuration example](examples/insights-codex-hooks.json).
The Windows example assumes a dedicated accepted installation under
`C:\BriefBoard\accepted`. Supply your accepted installation's absolute
path without spaces and review it before trusting the hook.
It forwards stdin to the adjacent BriefBoard entry and the trusted Node at
`C:\Program Files\nodejs\node.exe`. Verify both paths against your installation.
Add the two entries to your chosen existing local Codex hook scope without
replacing any other entries. Review and trust this command in `/hooks` or
the Codex desktop hook settings. BriefBoard does not install, enable or
approve it automatically. Start the Codex session from the enrolled root.
An optional `--alias LUNA` argument verifies that root's enrolled identity.
Case, compatibility characters and accents normalize before the alias
lookup. The same alias cannot be registered to a different project identity.

The command hook accepts a bounded local stdin message and writes no stdout.
It observes `SessionStart` with source `startup` and `SessionEnd` with reason
`other`. The input working directory must match the hook process directory
and that directory must be explicitly enrolled. A BriefBoard-managed child
with the project marker set is skipped. Duplicate callbacks keep the first
observation for each boundary while the record is retained. The raw
session identity is hashed locally. Prompts, paths, transcript contents
and other packet fields are excluded. An optional model slug in the supported
grammar is recorded as reported by the hook. It supplies no usage or price.

An observed end may represent normal close, archive or idle close and does
not establish task, process or model success. A matched start and end measure
the wall-clock window between hook observations, including idle time.
Missing boundaries remain visible as incomplete measurement. The observer
does not backfill historical provider activity.

The Insights view, JSON and CSV keep direct session observations separate
from live board and historical data. Exports omit aliases, paths and source
IDs, and replace model identifiers with export-local labels. JSON uses an
export-local session label to link the two observed boundaries. To stop
collection, disable the project's enrollment or remove the two optional
hook entries following your existing Codex trust workflow.
