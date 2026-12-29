# BriefBoard

English · [Русский](https://github.com/shinKatana0/briefboard/blob/main/doc/locales/README.ru.md) · [日本語](https://github.com/shinKatana0/briefboard/blob/main/doc/locales/README.ja.md)

**A local board for managing AI coding agents in your Git project.** Give Claude Code a task, ask Codex CLI or Kimi CLI to review the branch, and decide what to merge. The brief and the work stay linked when you close the terminal.

[![Tasks in the Harbor demo, from backlog to review](https://raw.githubusercontent.com/shinKatana0/briefboard/main/doc/screenshots/board-light.png)](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/gallery.md)

## Try it in an existing project

In a trusted Git project, use Node.js 21+ (prefer 22 or 24), npm and a browser. Start on a clean branch. No agent or BriefBoard account is required.

```sh
npx briefboard
```

Open the local URL printed in your terminal. Choose **New task** to create a card. Press Ctrl+C to stop the board and repeat the same command to return.

On first launch BriefBoard adds board files at the Git root, even if you start in a subfolder. Review the changes before committing. Add `.briefboard/` to the root `.gitignore` yourself before staging anything. Check from the root in another terminal if you plan to share your work.

```sh
git check-ignore .briefboard/installed.json
git ls-files .briefboard/
```

The first check should print the manifest path and the second should list no files. Resolve any tracked local files before sharing. Make a first commit before running a worker. Its separate checkout starts with committed files.

## Give one agent the change and another the review

Claude Code implements. Codex reviews. You decide what to merge.

Install and sign in to each CLI separately. Open **Agents**, select a worker and a reviewer, then choose **Save and enable**. Codex CLI, Claude Code and Kimi CLI can take either role. For one agent, choose **I’ll review the change**. Detection checks the executable path only. Saving makes no model call. Starting a session may send code to a provider and incur charges.

1. Choose **New task**, enter “Add a usage example” and choose **Create and write brief**. Describe the result and list one acceptance criterion per line. Try “The README shows one command and its expected output”. Add constraints if needed.
2. Choose **Preview**, then **Save and move to Open**. Read the brief and choose **Approve and mark Ready**. Resolve any blocking dependencies first. No model is needed.
3. Choose **Start work** and confirm. Follow the log. In **Review**, start the reviewer or inspect the diff yourself. Test the change and send it back if needed. Merge it yourself before choosing **Accept**.

[First task, agent setup and manual review](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/start.en.md) · [Six workflows](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/workflows.en.md) · [See the board in light and dark themes](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/gallery.md)

## When several tasks are running

- **Attention** brings requests for a decision together. Open one to see what the agent needs from you.
- **Storage** shows free space and can measure folders you select. Cleanup requires separate permission.
- **[Insights](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/insights.en.md)** Compare managed runs with sessions you open directly in Codex, Claude Code or Kimi CLI. Check which sessions reported a model, duration or token counts before comparing them.

### Your development activity belongs to you.

- No BriefBoard account required. No usage analytics sent to BriefBoard.
- No automatic agent monitoring. Choose each source separately for each project.
- Optional analytics stay local. Insights stores no prompts or source code.

Read [what stays on disk and how to remove it](https://github.com/shinKatana0/briefboard/blob/main/PRIVACY.md). Agent providers may process code and charge for requests.

Tasks and briefs are Markdown in `doc/`. Keep session logs in `.briefboard/` private. Optional analytics live in `~/.briefboard/insights-v1` by default. The board runs locally without a hosted service. Windows and Linux are tested. macOS is unverified.

[Upgrade, recover or uninstall](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/start.en.md#upgrade-recover-or-remove) · [User guide](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/guide.en.md) · [Security](https://github.com/shinKatana0/briefboard/blob/main/SECURITY.md) · [Changes](https://github.com/shinKatana0/briefboard/blob/main/CHANGELOG.md)

<details>
<summary>CLI reference and custom Claude Code commands</summary>

## What it has been run on

The original Windows 11 live trial used one coding CLI (Claude Code 2.1.232) and no second one has been tried in that setup. Codex CLI and Kimi CLI presets have separate tests with simulated agents. Other CLIs meeting the requirements below should work. In custom mode nothing checks which agent you launch. Linux validation runs the whole suite in a Debian container. Platform-specific tests can skip. The suite on macOS has never been run by the project, so that platform is not supported.

## The board UI

Drag a task from "Open" back into "Backlog". Nothing is erased. The move needs no confirmation unless it would stop a briefing session. **Start the briefing session** changes no status.

In Attention, `NEEDS DECISION 20 · 3 undecided` means 20 requests, including those already answered, of which three still need you. If all 20 need a decision, the heading reads `NEEDS DECISION 20`.

`BRIEFBOARD_WATCHDOG_MS` sets the Git polling interval. The default and minimum are `10000` ms. Even `0` becomes the minimum. To disable it, set `off`. The warning reads `Write "off" to stop the board asking git at all.`

## Agent sessions

With a briefing command configured, moving a task to Open starts briefing only if it has no brief. Use **Start the briefing session** to request another pass.

### What briefboard needs from an agent

The CLI should take a prompt, work with local files, report via `node tools/task.mjs` and exit without interactive stdin or a terminal. BriefBoard sets `BRIEFBOARD_` options. Claude Code owns `--allowedTools` and its default permissions. Another CLI may take the opposite approach and allow writes by default.

### Tool permissions: without them the session writes nothing

The Bash examples below start separate servers for briefing, implementation and review. Use them instead of presets only after checking each permission, command and project test. Broad Git and script access can change files. External calls may cost money.

```bash
BRIEFBOARD_SESSION_CMD='claude -p "Take task {id} from doc/backlog.md and act per agents/ORCHESTRATOR.md.
First read the task and its whole description.
If the requirements are clear: write the brief into doc/brief/ and set the task to ready.
If you have even one substantive question: do NOT set ready. Append a section titled
### Session questions
to the end of the task description, one concrete answerable question per bullet, leave the task in open, and stop.
Never invent an answer for the user, and never bury a doubt in the text of the brief.
If that section is already there and now carries answers: take them into account, write the brief, set ready."
--allowedTools "Read,Glob,Grep,Edit(doc/brief/**),Bash(node tools/task.mjs:*)"' \
  node server/server.js
```

```bash
BRIEFBOARD_WORKER_CMD='claude -p "Implement task {id} from doc/backlog.md per agents/WORKER.md.
You are ALREADY isolated: the board started you in your own git worktree on branch task/{id}. Do not create another worktree or switch branches.
Your worktree was made from the last commit, so a brief written minutes ago and not yet committed is NOT in it. Read the task and its briefs from the SHARED checkout, whose path the board puts in AGENTBOARD_ROOT — print it with: printenv AGENTBOARD_ROOT
node tools/task.mjs show {id}
Then read ALL the briefs it lists, at $AGENTBOARD_ROOT/doc/brief/{id}-*.md — those files, never the doc/brief inside your worktree; do not copy them into it and do not commit them.
Implement exactly what they describe — nothing beyond their scope. Cover the change with tests, and commit each finished piece on your branch as you go — a session cut off by a limit loses everything uncommitted.
Do NOT set the task to in_progress: the drop on the board already did that.
Write the status and your report with the CLI below — it already writes to the backlog of the SHARED checkout, never to the copy inside your worktree, so it needs no path and no environment prefix:
node tools/task.mjs status {id} review
Put the report there with the same CLI, using the note command shown in agents/WORKER.md step 3 — never by editing doc/backlog.md.
Your branch must contain no changes to doc/backlog.md at all.
Anything you find along the way that deserves a card of its own — a bug, a missing capability, scope left outside this task, an external blocker — is filed as a SEPARATE task with the same CLI, with the type that fits it. Do not fix it quietly, do not widen your task, and do not leave it only in the report; file it and carry on:
node tools/task.mjs add --type bug|feature|external --priority Major --title ... --desc Found while working on {id}
If the briefs are unclear or contradictory: do NOT guess and do NOT set review. Append a section titled
### Session questions
to the end of the task description with that same note command, one concrete answerable question per bullet, leave the task in in_progress, and stop.
If that section is already there and now carries answers: take them into account and carry the work on.
If a brief asks you to check how something looks, look: this takes a picture of the board and prints its path, and you read the png like any other file.
node tools/screenshot.mjs --lang en"
--allowedTools "Read,Glob,Grep,Edit(**),Bash(printenv:*),Bash(git:*),Bash(node tools/task.mjs:*),Bash(node tools/screenshot.mjs:*),Bash(npm test),Bash(npm run:*),Bash(node --test:*)"
--disallowedTools "Edit(doc/backlog.md)"' \
  node server/server.js
```

```bash
BRIEFBOARD_REVIEW_CMD='claude -p "Review task {id} of this project and write a verdict.
The board started you in the project directory — do not create a worktree and do not switch branches. Its path is in AGENTBOARD_ROOT: printenv AGENTBOARD_ROOT
The --full below is what prints the worker report, which you are reviewing; without it show leaves reports out:
node tools/task.mjs show {id} --full
Read ALL the briefs it lists, at $AGENTBOARD_ROOT/doc/brief/{id}-*.md
The work is on branch task/{id}. Read what it changed, without checking anything out:
git log --oneline HEAD..task/{id}
git diff HEAD...task/{id}
Run the tests on that branch in the worktree the worker left behind, which is that branch checked out:
cd .briefboard/worktrees/{id} && npm test
If that directory is not there, do not test something else — say so in the verdict.
Write your verdict with this CLI, and it is your ONLY output. The text comes from stdin, so use a heredoc as agents/WORKER.md step 3 shows:
node tools/task.mjs note {id} --section '\''Review verdict'\'' --text -
Say in it: which acceptance criteria of the briefs are met and which are not, what the tests did, what you would change, and plainly whether you would merge it.
Do NOT set any status, done least of all. Do NOT merge, do NOT rebase, do NOT delete the worktree. You have no permission to write code, and that is deliberate: report what you found, do not repair it.
If the briefs or the diff leave you unable to judge: append a section titled
### Session questions
with that same note command, one concrete answerable question per bullet, leave the task in review, and stop.
A criterion about how something looks is judged by looking, not by reading the diff — this photographs the board and prints the path of the png, which you read like any other file:
node tools/screenshot.mjs --lang en"
--allowedTools "Read,Glob,Grep,Bash(printenv:*),Bash(cd:*),Bash(git log:*),Bash(git diff:*),Bash(git show:*),Bash(git status:*),Bash(git branch:*),Bash(node tools/task.mjs:*),Bash(node tools/screenshot.mjs:*),Bash(npm test),Bash(npm run:*),Bash(node --test:*)"
--disallowedTools "Edit,Write,NotebookEdit"' \
  node server/server.js
```

### Isolated sessions

A worktree starts with committed files. If `node_modules` is missing, declare a trusted `BRIEFBOARD_SETUP_CMD` and allow for the installation cost per task. If you have the agent install dependencies instead, grant only the needed commands through its permissions (Claude's `--allowedTools`). Nobody can approve an interactive request in a headless session.

BriefBoard never merges. After you merge, choose **Accept**. A “not merged” warning calls for checking the branch. Use **Remove the worktree** only after verifying the work has landed and no session still uses it.

### The run profile

Declare `BRIEFBOARD_PROFILES` and include `{profile}` in the `BRIEFBOARD_SESSION_CMD` or `BRIEFBOARD_WORKER_CMD` that uses it. Adapt this example to your executable and accepted modes.

```bash
BRIEFBOARD_PROFILES='deep, fast' \
BRIEFBOARD_WORKER_CMD='agent --mode {profile} -p "Implement task {id} ..."' \
  node server/server.js
```

### An empty log

The CLI can buffer output until it exits. For Claude Code, this streaming variant writes JSON. Replace the sample prompt with your own.

```bash
BRIEFBOARD_SESSION_CMD='claude -p "…the prompt…"
--output-format stream-json --include-partial-messages --verbose
--allowedTools "Read,Glob,Grep,Edit(doc/brief/**),Bash(node tools/task.mjs:*)"' \
  node server/server.js
```

### What a task took

Claude Code 2.1.232 in text mode prints no token totals. The cost of switching to `--output-format json` is a less readable log. A broad pattern can match the same total twice. Always count the matches in your own log. Set `BRIEFBOARD_TOKENS_MODE` to `last` for a running total or use `sum` (default) for incremental counts. This example depends on field order.

```bash
BRIEFBOARD_TOKENS_RE='"cache_read_input_tokens":\s*\d+,"output_tokens":\s*(\d+)' \
BRIEFBOARD_SESSION_CMD='claude -p "…the prompt…" --output-format json
--allowedTools "Read,Glob,Grep,Edit(doc/brief/**),Bash(node tools/task.mjs:*)"' \
  node server/server.js
```

## Running in the background

On Windows and Linux, `npx briefboard serve --detach` holds agent sessions until you stop the board. It starts for the project `AGENTBOARD_ROOT` points to, otherwise the current directory. Use `--port auto` to leave the usual 4571-4590 range free. Check `npx briefboard status` and `~/.briefboard/logs/` for startup problems. Finish work before `npx briefboard stop` because stopping the server kills the sessions it owns. The wait is bounded. If a descendant keeps a log open, a `running` record can remain until the next board start.

## Updating an installed project

- **The plan comes first.** Preview with `briefboard update`. Check each label against your backup. The labels are `up to date`, `outdated`, `MODIFIED LOCALLY`, `new in package`, `no manifest`, `unknown provenance`, `block removed` and `markers malformed`.
- Stop sessions and the board before applying changes. A missing manifest can result in replacements after backup. [Check conflicts and restore a snapshot](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/start.en.md#upgrade-recover-or-remove).

## CLI reference

Prefix `briefboard` with `npx`. Run task commands from the initialized root. The following is a syntax reference with example IDs and placeholders. Running every line would change tasks and could start agents. In particular, `acceptance-review` can send criteria and a worker report to a configured model endpoint.

```text
briefboard agents [--worker TOOL] [--reviewer TOOL] [--save [--replace]]
briefboard serve --agents [--detach]
briefboard insights enroll [--project PATH] [--project-id ID]
briefboard insights status [--project PATH]
briefboard insights import [--project PATH] [--utc-offset OFFSET] [--apply]
briefboard insights disable [--project PATH]
briefboard insights alias --name NAME
briefboard insights consent [--project PATH] [--enable SOURCE | --disable SOURCE]
briefboard insights hooks <status|install|remove> <codex|claude|kimi>
briefboard insights retention --days N
briefboard insights delete --confirm PROJECT_ID [--project PATH]
briefboard insights prune
briefboard init
briefboard update [--apply] [--force]
briefboard --version
briefboard serve [--port N]
briefboard serve --detach
briefboard status
briefboard status --all-projects
briefboard stop [--pid N]
briefboard stop --pid N --all-projects
node tools/task.mjs add --type feature|bug|external --priority Blocker|Critical|Major|Medium|Minor --title "..." [--desc "..."] [--labels ui,docs]
node tools/task.mjs status T-0007 <backlog|open|ready|in_progress|review|done|cancelled>
node tools/task.mjs priority T-0007 <Blocker|Critical|Major|Medium|Minor>
node tools/task.mjs depends T-0007 T-0005,T-0006
node tools/task.mjs depends T-0007 --clear
node tools/task.mjs labels T-0007 ui,docs
node tools/task.mjs labels T-0007 --clear
node tools/task.mjs profile T-0007 fast
node tools/task.mjs profile T-0007 --clear
node tools/task.mjs brief T-0007 <slug>
node tools/task.mjs link T-0007-01
node tools/task.mjs note T-0007 --section "Worker report" --text "..."
node tools/task.mjs note T-0007 --section "Worker report" --text -
node tools/task.mjs show T-0007
node tools/task.mjs show T-0007 --full
node tools/task.mjs list [--status ready] [--label ui,docs] [--all] [--json]
node tools/task.mjs runnable [--label ui,docs] [--status ready] [--json]
node tools/task.mjs summary [--label ui,docs] [--json]
node tools/task.mjs start T-0007 [--json]
node tools/task.mjs review-start T-0007 [--json]
node tools/task.mjs rework T-0007 [--json]
node tools/task.mjs resume T-0007 [--json]
node tools/task.mjs acceptance-review T-0007 [--brief T-0007-01] [--json]
node tools/task.mjs review-record T-0007 [--brief T-0007-01] [--json]
node tools/task.mjs review-record T-0007 --criterion 3 --verdict satisfied|not-satisfied|insufficient-evidence --reasoning "..." [--evidence <type>:<ref>] [--new]
node tools/task.mjs decision-record [--subject <task|item>:<id>] [--json]
node tools/task.mjs decision-record --subject <task|item>:<id> --actor "..." --type approve|reject|note [--reason "..."] [--context "..."]
node tools/task.mjs archive [--dry-run]
node tools/task.mjs board
node tools/task.mjs sessions
node tools/task.mjs release-session T-0007 [--confirm] [--json]
node tools/task.mjs insights <enable|disable|status|prune> [--project <existing-project-id>]
node tools/task.mjs validate
node tools/task.mjs
```

[doc/producer-contract.md](doc/producer-contract.md)

</details>

[Contributing](https://github.com/shinKatana0/briefboard/blob/main/CONTRIBUTING.md) · [MIT](https://github.com/shinKatana0/briefboard/blob/main/LICENSE)
