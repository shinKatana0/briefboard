[Quick start](start.en.md) · [Reference](guide.en.md) · [Русский](workflows.ru.md)

# Working with your agents

For the examples below, run `npx briefboard` and choose **Agents**. Pick a worker and a reviewer or **I’ll review the change**. Confirm **Save and enable** after checking both roles. Existing roles are replaced. Set up login in each tool first. The terminal presets below are alternatives for scripts.

Follow the [installation steps](start.en.md) and commit the board files before starting
a worker. For direct Codex observation alone, skip ahead to [example 4](#4-observe-codex-without-a-board-in-your-repository).

## Which connection do I need?

| Tool you already use | Worker or reviewer selection | Direct observation outside the board |
| --- | --- | --- |
| Codex CLI with `exec` | `codex` | Optional approved hooks |
| Codex Desktop | Use the separate CLI for managed roles | Optional approved hooks |
| Claude Code with `-p` | `claude` | Unavailable |
| Claude Code already using Moonshot | `claude:moonshot` | Unavailable |
| Kimi CLI with `-p` | `kimi` or `kimi:moonshot` if known | Unavailable |
| Custom CLI, including one using a compatible API | Set `BRIEFBOARD_WORKER_CMD` or `BRIEFBOARD_REVIEW_CMD` before plain `npx briefboard serve`. See [command templates](guide.en.md#10-agent-sessions-opt-in). | Unavailable |

1. **Install** your CLI separately. Check that the version you use supports the invocation above.
2. **Check discovery** with `npx briefboard agents`. It searches PATH for Git and the three preset tools without running them. On Windows use native executables outside the project. A command shim alone will not appear. For custom commands, verify the executable yourself.
3. **Sign in** through your CLI's own account or setup flow. Check access to your chosen model there. BriefBoard cannot verify login, billing or permissions.
4. **Choose roles.** Preview the selection without `--save`. Add it to save all selected roles for this project. A changed executable path requires a fresh check. Replace an existing selection only deliberately with `--save --replace`, specifying every role you want to keep. Start with `npx briefboard serve --agents`. Use a separate shell without custom agent settings if they conflict.
5. **Verify a run** in the card's session log. Confirm dispatch only when you are ready for a provider to receive project material and potentially charge you. If an agent cannot write or commit, check its permissions and the worktree dependencies before resuming.
6. **Verify collection separately.** After [enrollment](insights.en.md), look for the actual run in Insights. A saved role or an approved hook alone tells you nothing about incoming events.

A suffix describes the provider, leaving routing and model selection to your CLI.
Without a declaration the provider can remain unknown. Insights can distinguish roles,
attempts and elapsed times. A [declared model](../insights-managed-attribution.md)
does not establish the model actually used. Token counts and costs need supporting data.
To stop using saved roles, finish active sessions, press Ctrl+C in the foreground
server and restart with plain `npx briefboard serve` in a shell without agent
settings. This leaves saved roles intact. Remove custom commands from your startup
environment if you want to disable them too.

## 1. Pick up a Codex task tomorrow

Create a task called “Add a usage example” and move it to Open. Follow the
[brief steps](start.en.md) and include a check such as “the command prints the
version shown in the package manifest”. Save the files. To run Codex from the board,
select `npx briefboard agents --worker codex --save` and start with `--agents` as above.
Move the ready task to In Progress and confirm. Record remaining questions on the card.

After the run, reopen the board in the same project. Read the brief and report
before continuing. The files preserve decisions across sessions. A new process
does not inherit the previous chat. If you change your mind before writing
the brief, drag the card from Open to Cancelled. Check Git changes separately.

## 2. Ask Codex to check Claude Code's changes

In **Agents**, select Claude Code for work and Codex CLI for review.
Save and enable the roles, then let Claude work on the brief from example 1.
In Review, choose **Start the review session**. Read Codex's findings in the log
and verify the example yourself. If the output is missing, use **Send back for rework**
to continue on the worker's branch. This starts another run. Otherwise inspect the
diff, merge the approved branch yourself and choose **Accept**. You can leave
the task in Review while deciding. A successful process exit cannot approve the change.

## 3. Have Claude Code review a Kimi implementation

Select `npx briefboard agents --worker kimi --reviewer claude --save` and follow
example 2. If the reviewer already uses Moonshot, use `claude:moonshot` in the
selection. To switch the next correction to Codex, wait for both sessions to finish,
stop the board, save `npx briefboard agents --worker codex --reviewer claude --save --replace`
and restart with saved roles before requesting rework. Keep any known provider
suffixes. In an enrolled project, inspect each attempt separately by task ID.
Changing roles affects subsequent launches. Restore the earlier pair the same way.

## 4. Observe Codex without a board in your repository

Run `npx briefboard insights enroll` from the exact directory where you open Codex.
Use the [permanent installation and hook instructions](start.en.md) and adapt
the [example](../examples/insights-codex-hooks.json) to your executable paths.
Merge both entries into your existing hooks. Review and approve them in Desktop
**Settings → Hooks** or CLI `/hooks` if supported. Leave other entries intact.

Open a fresh session in that directory, then close it. Check **Insights** on a local
board using the same profile. Only `SessionStart` with `startup` and `SessionEnd`
with `other` qualify. Check both working directories and the installed command
if nothing arrives. The interval includes idle time. It cannot prove task success
or recover earlier conversations. Remove just these two entries to stop observing.
Use `npx briefboard insights disable` to stop all collection for this directory.

## 5. Compare activity across projects

In each authorized root, run `npx briefboard insights enroll` then
`npx briefboard insights status` under the same local account and data home.
Use separate project IDs for independent repositories. Preview existing task
and session records with `npx briefboard insights import`. Add `--apply`
only after checking the source and counts. On a local board, open **Insights**,
choose a period and compare projects. Check coverage before comparing durations.
Older installations may provide only imported history. Disable collection
individually as in example 4. [Retained data and redacted downloads](insights.en.md).

## 6. Find what is filling the disk

Open **Storage** for free space. To inspect specific folders, configure only
[authorized local roots](guide.en.md#storage-inventory) and restart. Compare two
complete scans under **Storage growth**. Logical size does not predict recoverable space.

If disposable briefing output is the cause, set `BRIEFBOARD_ORDINARY_SESSION_OUTPUT=briefing`
in the server's environment before starting it. New eligible briefings retain at
most five 20 MiB segments per run by default. Older output can roll off permanently.
Worker and reviewer logs, existing logs and token-accounted commands are excluded.
This is a per-run bound. Automatic cleanup is a separate opt-in.
Remove the setting and restart to restore full capture for future runs.
Remove the inventory roots and restart to stop scanning them.
