English · [Русский](start.ru.md) · [日本語](start.ja.md)

# From an existing project to a reviewed change

You can try the board without connecting an agent. If you already use Codex Desktop and only want session statistics, [start with the observer](workflows.en.md) and skip installation in your repository.

## Open your board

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

## Connect a CLI

Claude Code implements. Codex reviews. You decide what to merge.

Install and sign in to each CLI separately. Open **Agents**, select a worker and a reviewer, then choose **Save and enable**. Codex CLI, Claude Code and Kimi CLI can take either role. For one agent, choose **I’ll review the change**. Detection checks the executable path only. Saving makes no model call. Starting a session may send code to a provider and incur charges.

When the welcome panel appears, choose tasks, agents or Insights, or skip it. The board works without Git for tasks alone. Managed work requires a Git project. If another board already runs, check its URL. For read-only agent settings, finish active sessions and restart with `npx briefboard`.

**Can I switch agents off?** In **Agents**, choose **Disable on this board**. Saved roles persist by project. Check which roles are enabled after restarting. Saving a new selection replaces both roles.

**Do I need a terminal for each task?** No. Use the form below. For scripts, `npx briefboard init` installs the project files separately and `npx briefboard serve` starts the board. See `npx briefboard --help`. For a CLI-only setup, use the following alternatives.

Use `npx briefboard agents` to check Git and the installed executables on PATH. Windows presets require native .exe files outside your project. Detection leaves version, permissions and login unverified. Authenticate separately. Run only the example that fits your setup, then add `--save` to store the complete role selection. One role is enough.

| Installed CLI | Preview |
| --- | --- |
| Codex CLI | `npx briefboard agents --worker codex` |
| Claude Code | `npx briefboard agents --worker claude --reviewer claude` |
| Kimi CLI | `npx briefboard agents --worker kimi` |
| Kimi via Moonshot, Claude reviewer via Anthropic | `npx briefboard agents --worker kimi:moonshot --reviewer claude:anthropic` |
| Claude Code already pointed at Moonshot | `npx briefboard agents --worker claude:moonshot` |

Only add a backend label when you know the configured service. Labels leave routing and model selection unchanged. An omitted backend stays unknown. Saved roles live under `~/.briefboard/agents` by project path. Preview changes first. `--save --replace` replaces the full selection. Use `npx briefboard serve --agents` on each start. Without presets, `npx briefboard serve` uses your existing environment, including custom command templates and `BRIEFBOARD_PROFILES`. Keep this route for [custom agents](guide.en.md#10-agent-sessions-opt-in) and [explicit model declarations](../insights-managed-attribution.md). A custom OpenAI-compatible endpoint for `acceptance-review` is a separate opt-in that can transmit criteria and the worker report. Its output needs human verification.

For a worker only, run `npx briefboard agents --worker claude --save` (substitute `codex` or `kimi` as needed), then `npx briefboard serve --agents`. You will review the work yourself. To use Claude Code for implementation and Codex CLI for review instead, run these two commands.

```sh
npx briefboard agents --worker claude --reviewer codex --save
npx briefboard serve --agents
```

## Your first change

1. Choose **New task**, enter “Add a usage example” and choose **Create and write brief**. Describe the result and list one acceptance criterion per line. Try “The README shows one command and its expected output”. Add constraints if needed.
2. Choose **Preview**, then **Save and move to Open**. Read the brief and choose **Approve and mark Ready**. Resolve any blocking dependencies first. No model is needed.
3. Choose **Start work** and confirm. External providers may receive code and charge for usage. Watch the card's session log. A worker runs on its task branch in a separate checkout with committed files. Install project dependencies there if required. Leave permissions in place. If writing the shared status or committing is blocked, inspect the log and resolve the missing permission with your agent before resuming.
4. In **Review**, skip the review session if you saved only a worker. If you saved a reviewer, choose **Start the review session** and read its findings in the log. Either way, inspect the task branch diff and run your tests in the worker’s worktree. A successful process exit does not approve the change. If it needs fixing, choose **Send back for rework** to start another attempt on the existing branch. To have Codex correct Kimi's work, finish active sessions, stop the board, re-save both roles with `--worker codex --reviewer claude --save --replace` and restart with `--agents` before requesting rework.
5. When satisfied, verify your current target branch, review the merge command shown on the card, run it yourself, then choose **Accept**. Stop the foreground server with Ctrl+C once agents have finished.

## Find decisions, disk usage and measurements

- **Attention** groups requests for input. Inspect the item and its evidence before deciding. A human decision, a review record and a Git merge are separate facts.
- **Storage** shows available capacity on first open. [Configure roots](guide.en.md#storage-inventory) only for authorized local directories. Preview settings before saving. Incomplete inventories cannot establish that files are safe to delete. Cleanup of verified disposable output requires separate opt-in.
- **Insights** is off until enrollment. Run `npx briefboard insights enroll` in the chosen root, then `npx briefboard insights status`. Choose **Insights** on a local board. Preview `npx briefboard insights import` before adding `--apply` to import structured history. Repetition deduplicates unchanged records. [Coverage, export and retention](insights.en.md).
- To observe Codex without installing a board in your project, enroll the directory and use [the two command hooks](../insights-foundation.md#observe-local-codex-sessions-with-optional-command-hooks). Install the CLI package in a dedicated permanent directory, for example `npm install --prefix ./observer-tools briefboard@0.8.1` **outside the project**. Review the [example](../examples/insights-codex-hooks.json) and use the absolute path to `observer-tools/node_modules/briefboard/bin/insights-codex-hook.cmd` on Windows or the executable `observer-tools/node_modules/.bin/briefboard insights codex-hook` on Linux. Avoid spaces in the hook command path, temporary npx caches and disposable worktrees. Merge only the two entries with existing user hooks. Review both in Desktop **Settings → Hooks** or CLI `/hooks`. Use the same data home and open new sessions from the exact enrolled root. Only matching startup and end callbacks count. Direct Claude and Kimi observation is unavailable. Refresh after a new session and check the latest managed and Codex hook events separately. The optional check of `~/.codex/hooks.json` only looks for entries. Confirm trust in Codex itself.

## Privacy and troubleshooting

Session logs may contain sensitive output. Keep them private. Insights stores minimized local records separately under `~/.briefboard/insights-v1`, with a default retention policy of 365 days and 500 MiB. Check the directory printed by status if you use `BRIEFBOARD_HOME`. Inspect redacted exports before sharing. Missing usage, cost and human intervention remain unknown. A declared model provides no proof of billing.

If no worker appears, check the project root, first commit, native CLI path and saved roles. Check **Agents** and enable the saved roles for this launch. If a custom agent environment is detected, use plain `serve`. When a provider needs interactive login or consent, finish that step in its own CLI. If the board seems missing, check the URL printed at startup or run `npx briefboard status`. A stale record needs independent confirmation that the original process has ended.

## Upgrade, recover or remove

Stop the board after active sessions finish. Back up your working files, including untracked content and `.briefboard/installed.json`. Run `npx briefboard@0.8.1 update` to read the plan. Review conflicts before `npx briefboard@0.8.1 update --apply`. Avoid `--force`. Repeat the preview, inspect the diff and restart. To roll back, restore the previous runtime files and matching manifest from your snapshot. Replaced files are backed up in `.briefboard/backup/`. Compare newly added files separately.

For removal, first save your Insights ID, run `npx briefboard insights disable` in each enrolled root and remove only the two hooks you added. Disabling preserves history. Stop boards, keep task data and review any unmerged agent work. Use the manifest to identify installed files, remove only unchanged additions and strip only the marked sections from existing instruction files. Preserve unrelated files, backups and other projects' settings. Keep or separately remove the dedicated observer package and your own saved role file. See [local data removal](insights.en.md#storage-and-available-coverage).
