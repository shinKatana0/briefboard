[Quick start](start.en.md) · [Agent setup](workflows.en.md) · [Наблюдение и статистика по-русски](workflows.ru.md#5-сравнить-активность-в-нескольких-проектах)

# Insights on a local board

Use Insights to see how long observed runs took or which tasks came back for
rework. Collection starts off. Activate only directories you control.
[Direct Codex sessions](workflows.en.md#4-observe-codex-without-a-board-in-your-repository)
need separate hooks. [Managed run declarations](../insights-managed-attribution.md)
describe roles and providers. Neither feature verifies your provider account.

## Check the active source

On a board launched with `npx briefboard`, open **Insights**. Compare the latest event from the board with the latest Codex hook event for this project. Check the report period and project filter before concluding that events are missing.

The optional hook check looks for standard entries in `~/.codex/hooks.json`. Approve both commands in Codex yourself. Start a new session in the enrolled root, finish it and refresh the report. Finding entries alone cannot establish trust or prove delivery. For Claude Code and Kimi, check runs started from the board.

## Enroll a project

From an authorized project directory, run:

```powershell
npx briefboard insights enroll
npx briefboard insights status
npx briefboard serve
```

In the repository checkout, replace `npx briefboard` with `node bin/briefboard-init.mjs`.
Open the board on the loopback address it prints and choose **Insights**. The page offers
7, 30 and 90 days or all retained observations. Pick a project to filter the report, or enter a task ID to inspect
its recorded history. Use **Download redacted JSON** or **Download redacted CSV** to
analyze the period locally. The downloadable files use export-local labels instead
of project paths, names or task identifiers.

Use `--project <absolute path>` to enroll another authorized directory from the same
shell. To connect a known worktree or moved project, supply
`--project-id <ID from its original enrollment>`. Keep separate projects on separate IDs,
even if their directory names match. A shared data home aggregates board instances
running under the same owner profile. Older board versions may have historical records
available without a live collector. Enrolling a directory does not update or install it.

`npx briefboard insights disable` stops capture for the current directory while preserving
its observations. Use `--project` to select a different enrolled directory. Save its ID
from `npx briefboard insights status` and use `npx briefboard insights enroll --project-id <ID>`
to resume the same identity. Direct loopback access is
required for the page and downloads. A public bind, reverse proxy headers and
cross-site requests are refused.

## Import supported history

Run a preview before applying:

```powershell
npx briefboard insights import
npx briefboard insights import --apply
```

Use `--project <absolute path>` for another already enrolled, authorized source.
The import reads only these supported files in that directory:

| File | Imported facts |
| --- | --- |
| `doc/backlog.md` and `doc/backlog-archive.md` | Task IDs, recorded current status and valid creation timestamps with explicit timezone provenance |
| `.briefboard/sessions/registry.json` version 1 | Recorded session kinds, starts and process endings, including elapsed duration when both endpoints are valid |

The command does not read session logs, prompts, task descriptions, private settings
or free-text review conversation into the event store. A current state is one dated
observation of that state. It does not certify when a task reached it. A process
exit does not certify a review, successful delivery or integration.
Pre-spawn claims are skipped and counted separately. A legacy run row with neither
a recorded process ID nor an observed exit is listed as unverified and does not
produce a run observation.

A backlog wall timestamp with no time zone stays unknown unless you explicitly
supply `--utc-offset <offset>` for dates that really share that verified offset. An
example is `--utc-offset +03:00`. Date-only entries do not become full timestamps.
Session registry timestamps with a zone are converted to UTC. The import reports
retained duration coverage, missing or unsupported files, invalid rows and any run
records that the registry already evicted. Untyped legacy token counts do not become
provider-neutral token observations. Review sessions do not stand in for verdicts.

Dry runs validate and count candidates without writing. Apply ingests in batches of
128 events. Repeat the same command after an interrupted import. Already committed
records are deduplicated and shown as duplicates. Repeated snapshots of a task in the
same state preserve the first observed timestamp. A worktree sharing the same project
ID does not inflate the metrics for the same run.

Each source file is bounded to 16 MiB and each import to 40,000 event candidates.
A source that changes during its read or resolves through a linked descendant is
refused. An output with missing sources, a cutoff, dropped events or a truncated
candidate scan represents partial coverage. The command reports retained facts even
if other sources are unavailable. It does not inspect unrelated roots.

## Storage and available coverage

`npx briefboard insights status` prints the exact local data directory, project enrollment
and collector health. By default Insights uses `insights-v1` inside BriefBoard's
application data home. Leave this on an owner-controlled persistent local volume.
`BRIEFBOARD_HOME` can point a separate test profile somewhere else. See the [local collection documentation](../insights-foundation.md) for the event schema and policy. The default recent-event
retention is 365 days and the event budget is 500 MiB. The owner can edit the
Insights-owned `policy.json` to set `retentionDays` or `maxBytes`, then run
`npx briefboard insights prune` for the Insights store only. To remove the local analytics
database, stop all boards using that home, disable its collectors and remove the
`insights-v1` directory after protecting any reports you wish to keep. Project
ledgers and workflow evidence belong to the projects and are unaffected.

The browser reads at most 5,000 stored observations per report before filtering the
period. A cutoff is disclosed in the report and its downloads. A project selection
limits the dataset to that project, but does not remove a cutoff within a large project.
The bounds keep interactive reports from using an unlimited amount of memory. Time
ranges, rates and denominators describe available observations. An unknown result
does not count as a successful outcome. An empty activity log cannot establish that
people never intervened. No provider credentials, usage APIs or price table are needed.
Provider, token or cost fields remain unknown wherever no reliable structured
observation is available. For disk usage, open [Storage](guide.en.md#storage-inventory) separately.
