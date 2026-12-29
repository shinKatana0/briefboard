[Quick start](start.en.md) · [Agent setup](workflows.en.md) · [Наблюдение и статистика по-русски](workflows.ru.md#5-сравнить-активность-в-нескольких-проектах)

# Insights on a local board

Open **Insights** on a local board to compare activity across projects. You can skip setup. [What stays on disk](../../PRIVACY.md) explains how analytics differ from task files and agent logs.

## Choose a project and source

Before upgrading, back up your Insights directory and hook settings. Update copied project tools and replace any old hook commands before changing source permissions. Existing registrations stay unchanged until you edit them. A new or edited registration uses a permissions format older collectors cannot read. Older tools can still manage tasks, but may warn and skip analytics. If you roll back, keep observation disabled until you have reviewed the saved settings. Restoring an older registration can restore broader permissions. Keep your event history separately.

In the project you want to measure, select just the sources you want in **Insights** and save. Or use a terminal from that project's root. This example opts in to task activity and runs started from the board only.

```sh
npx briefboard insights consent --enable managed
npx briefboard insights status
```

View a report on a board launched with `npx briefboard`. Choose today, a recent period or all available history. Filter by project, or inspect a task ID for its recorded history. Download redacted JSON or CSV for local analysis. Check coverage before comparing projects. Exported identifiers use labels local to the download.

Use `--project` with an absolute path for another authorized directory. A Git worktree or moved project needs its own permission. For a second location with the same task history, use `npx briefboard insights enroll --project-id ID`, replacing `ID` with the original project ID from `status`. This enrolls a new location for managed activity. Review its sources separately. Keep distinct projects on separate IDs. Disable a previous location before moving it.

Check choices with `npx briefboard insights consent`. Use `npx briefboard insights consent --disable managed` to turn off just that source, or `npx briefboard insights disable` to stop all sources at this location. Disabling preserves observations. The local report and downloads require direct loopback access.

## Connect a direct source

For sessions you start outside BriefBoard, choose **one** source below. You can do this without installing a board in your repository. It takes two separate actions, allowing the source for this project and installing a command hook for the tool. A hook is a small program the tool calls when a session starts or ends. It works while the board is closed.

| Tool | Source | User configuration | What the handler accepts |
| --- | --- | --- | --- |
| [Codex CLI and local Desktop](https://developers.openai.com/codex/hooks/) | `codex` | `~/.codex/hooks.json` | Session boundaries, supported models and, on compatible clients, request attempts with reported token counts |
| [Claude Code](https://code.claude.com/docs/en/hooks), including a Moonshot setup | `claude` | `~/.claude/settings.json` | Session boundaries and recognized model names when supplied |
| [Kimi CLI](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/hooks.html) | `kimi` | `~/.kimi-code/config.toml` | Session boundaries and recognized model names when supplied |

**Example for Claude Code.** In your project, opt in to this source only. Substitute `codex` or `kimi` in the commands for a different tool.

```sh
npx briefboard insights consent --enable claude
```

Outside your projects, choose a permanent private directory. Use a simple path without spaces. Install the package here once. Run the following in that same directory. On Windows PowerShell, use `.\observer-tools\node_modules\.bin\briefboard.cmd` for the executable if script execution is restricted. The Codex Windows handler requires Node at `C:\Program Files\nodejs\node.exe` and a package path without spaces.

```sh
npm install --prefix ./observer-tools briefboard@0.8.2
./observer-tools/node_modules/.bin/briefboard insights hooks status claude
./observer-tools/node_modules/.bin/briefboard insights hooks install claude
```

Back up the tool's configuration before running `install`. Installation changes that user's hook configuration. It does not sign you in or change provider routing. Keep this installation and Node available. Avoid temporary `npx` paths. Each tool's commands run with your permissions. Inspect them before granting trust. In Codex, review the entries using `/hooks` or Desktop **Settings → Hooks** where available. Follow the tool's own prompts for approval or reload.

**Verify.** Start a new local session in the authorized project, finish it and refresh Insights using the same profile. Check the source's last event for the project and period. A configured command does not prove trust or delivery. If nothing arrives, check the installed path, approvals, the tool's hook support and the selected project. The command's working directory must match the one in the event. A nested directory inherits the nearest registered location without crossing a Git root. A disabled location blocks inheritance.

**Disconnect.** Turn off the source in the project using `npx briefboard insights consent --disable claude`. To stop the tool invoking BriefBoard across all projects, return to the permanent installation's parent and run `./observer-tools/node_modules/.bin/briefboard insights hooks remove claude`. Keep unrelated entries. To repair an installation, check `status`, verify the paths and remove only the matching entries before installing again. Review trust again if the commands change.

## Upgrade existing observers

Before upgrading, pause existing observation. Disable affected projects and remove old BriefBoard commands from your tools. Back up configuration first. Update the [installed board files](start.en.md#upgrade-recover-or-remove) and the dedicated package. Earlier handlers and project copies cannot enforce the new per-source controls. For an existing supported Codex template, `insights hooks install codex --replace-legacy` from the permanent installation explicitly replaces the old entries. Inspect unmatched custom entries yourself. Never overwrite another tool's settings.

An existing active 0.8.1 enrollment covers managed collection. A disabled enrollment stays disabled. Direct observation with the new handlers needs a separate choice for each source and project, including Codex. Check your choices before resuming. No history is imported by an update.

## Read the measurements

- A session is counted once for its project and source identity. Resuming the same ID does not add a session. A matching start and end measure elapsed time including idle time. A missing end, a delayed shutdown or reuse of a closed ID limits this measurement. Overlapping sessions do not represent consecutive hours worked.
- Codex Desktop and CLI share a hook format. The report cannot reliably separate them. Managed children normally inherit a marker to suppress direct collection. Custom wrappers that strip this marker can break that protection. Direct activity is never assigned to a task by timing.
- A [declared model](../insights-managed-attribution.md) describes configuration. An observed model comes from an event. Neither establishes the billing provider. For Claude Code with Moonshot, keep the Claude source. An unknown provider stays unknown.
- Compatible Codex `PostModelRequest` events can report input, output, cached input, cache writes, reasoning and total tokens. Retries with distinct attempt numbers count separately. Repeated deliveries are deduplicated. Use reported totals. Cache and reasoning fields can overlap other counts. A missing sample stays unknown. Claude and Kimi lifecycle hooks do not provide complete session token totals. Configured managed counters can provide totals separately.
- A subscription, an API price estimate and a reported charge mean different things. These hooks do not supply a verified bill. BriefBoard does not calculate a price from a model name. Usage and duration alone cannot show whether a task succeeded or how much time you saved.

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
retention is 365 days and the event budget is 500 MiB. To change retention for **all** projects, for example to 90 days, run `npx briefboard insights retention --days 90`. The range is 1–3650 days. The local `policy.json` also accepts `maxBytes`. Expired records may be removed as new records arrive. Run `npx briefboard insights prune` to apply retention across the entire store.

To erase one project's observations, export any reports you want to keep and copy its project ID from `npx briefboard insights status` before disabling. Stop boards and hooks, disable every registered location sharing that ID, then run `npx briefboard insights delete --confirm ID` from the disabled root with the actual ID. This permanently deletes readable events for the shared project, keeping the disabled registration. Check for unreadable records separately. To remove the local analytics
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
