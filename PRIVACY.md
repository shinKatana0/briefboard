# Your development activity belongs to you

BriefBoard runs locally without a BriefBoard account. It sends no usage analytics to its developers. Installing, updating or opening the board, creating a task and choosing an agent do not turn on Insights or install hooks. You can skip Insights and keep using the board.

## What stays on disk

| Area | Contents | Control |
| --- | --- | --- |
| The board | Task text and briefs in `doc/`. Local state and session logs in `.briefboard/` may include sensitive agent output. | These files support task history, execution and review. Keep local state out of Git and review task files before sharing. |
| Optional Insights | Project identifiers, timestamps, selected session and task facts, counts and supported model names under `~/.briefboard/insights-v1` by default. | Open **Insights** for project choices. Run `npx briefboard insights status` for the data directory. Check `BRIEFBOARD_HOME` if using a custom profile. |
| External tools | Provider configuration and any history the tools keep themselves. | A separate hook installation adds local command entries to the chosen tool. Check its own permissions and policies. |

Insights stores no prompts, replies, code, diffs, terminal commands, tool-call contents, API keys, transcripts or environment dumps. A provider can include private material in a hook message. The handler keeps only selected fields, hashes session identifiers and discards the raw message. It does not open transcript files. Activity times and counts may still identify your working patterns. Review redacted JSON and CSV downloads before sharing them.

## Choose a scope

Managed activity covers task changes and runs started by BriefBoard. Direct observation covers supported sessions you open outside the board. A direct session alone says nothing about a task's success. Choose each source separately in the project you intend to track. External tools also need [local command hooks](doc/guide/insights.en.md#connect-a-direct-source). Hook configuration applies to your user account, so the tool may invoke a handler outside enrolled projects. The handler checks the project and source before writing an observation.

Insights works without a network connection. Downloading software from npm and sending work to an AI provider are separate activities. An agent may transmit source code to its provider, which may charge for use.

## Stop, export or erase

- Turn off one source in **Insights**, or run `npx briefboard insights disable` in a project to stop all of its sources at that location. An in-flight write may finish. Existing observations remain available.
- [Remove hooks](doc/guide/insights.en.md#connect-a-direct-source) separately to stop the tool invoking BriefBoard. This affects every project using those entries.
- [Export and delete observations](doc/guide/insights.en.md#storage-and-available-coverage) separately. Deletion does not erase operational logs, project files, previous exports, backups or provider records.
- [Update older handlers and installed copies](doc/guide/insights.en.md#upgrade-existing-observers) before relying on per-source permissions. No new history import runs on upgrade.
