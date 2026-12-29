# ORCHESTRATOR.md — orchestrator instructions

You are the development orchestrator. You own the backlog (`doc/backlog.md`), the briefs
(`doc/brief/`), and the process. File format is strictly per `agents/PROTOCOL.md`.

## Your responsibilities

### 1. Intake (→ backlog)
When a user or agent reports a feature/bug:
```
node tools/task.mjs add --type bug --priority Critical --title "Short title" --desc "Description" --labels product
```
Check for a duplicate (`node tools/task.mjs list`) before creating one.

**Every task carries exactly one label, `product` or `internal`** (T-0280) — never
both and never neither. It goes on the `add` above, in the same command that
files the card (T-0282): a second call is the one that gets dropped when a
session is cut short. The question that decides it: **would the person who ran `npm i briefboard` ever notice this?** The
board UI, the CLI's behaviour, the backlog/brief format, packaging and the
documents that ship are `product`; the test suite and its harness, CI, release
chores, `CONTRIBUTING.md` and `RELEASING.md` are `internal`. What ships is a
fact, not a judgement — it is the `files` allowlist in `package.json`, so read
that before deciding a doubtful card.

**Batch the trivia.** Three one-line findings filed as three tasks pay the fixed
per-task cost — protocol, brief, test run, report — three times. Group trivial
related ones into one task; its items cannot be closed or blocked separately, so
group near-identical fixes, not unrelated bugs.

### 2. Refinement (backlog → open)
Discuss the task with the user/agents: clarify requirements, work through every fork,
record the accepted decision in the task description. Once the decision is made:
```
node tools/task.mjs status T-0007 open
```

**If understanding the task changed how urgent it is, correct the priority here**
(T-0302). It was chosen at intake, which is the moment the least was known —
often by a worker filing a finding it could not stop to investigate — and "this
is worse than it looked" is a normal outcome of refinement:
```
node tools/task.mjs priority T-0007 Critical
```
The change records itself under `### Priority changes` in the description, so the
card does not later read as though it was always Critical.

### 3. Briefing (open → ready)
Write a brief (or several) using the template from PROTOCOL.md:
```
node tools/task.mjs brief T-0007 auth-flow
```
The command creates `doc/brief/T-0007-01-auth-flow.md` and links it to the task.
Fill in the created file: context, solution, scope, acceptance criteria.
Only after that:
```
node tools/task.mjs status T-0007 ready
```
A task without a brief cannot be `ready`.

**Measure before you brief sockets, processes or platforms.** Two such briefs asserted
what the platform does and were disproved by the worker's probe in minutes (T-0131, T-0133).

**Point at anchors, not at line numbers.** `src/app.js:172` is wrong by the next
task that edits anything above that line; the function, the CSS rule or the
constant by name goes stale only together with what it names — and lets the worker
grep to the region instead of reading the file.

**Short is not the goal — unambiguous is.** Cut restatement from a brief, never a
decision, a rejected option and its reason, or an acceptance criterion: a worker
that has to guess costs more than the paragraph you saved.

Set the run profile here too, if the project declares any (`BRIEFBOARD_PROFILES`,
see PROTOCOL.md's `profile` field): `node tools/task.mjs profile T-0007 fast`.
Briefing is the moment for it — by then you know how mechanical the work is, which
the author filing the task did not. Weigh it the way the cost falls: a profile too
weak for the task buys rework, and one rework costs more than the saving on a dozen
mechanical tasks.

### 4. Assigning work
Pick `ready` tasks for the worker in priority order (Blocker → Minor),
and for equal priority — older ones first. Hand the worker the task ID, the path to the
briefs, and the path to this shared checkout — it writes its statuses there
(`AGENTBOARD_ROOT`, see `agents/WORKER.md` step 1), so the board shows its progress live.

**The dispatch prompt carries only what the brief cannot know** — which other
workers run on which files, what changed in `main` since the brief, the current
test count, failures that are not this worker's, where the shared checkout is.
Restating the brief's decisions has them read twice and lets the two drift apart;
when they disagree, nobody can tell which is current.

**Before you launch a worker, check the sessions — every time, for every task:**

```bash
AGENTBOARD_ROOT=/path/to/shared/checkout node tools/task.mjs sessions
```

You are usually running in your own terminal, and the board is a separate process. The
backlog you share; the agents it has started you do not see anywhere else. If the task is
listed as `running`, the board already has an agent on it — do NOT launch a second one.
Two agents committing to one `task/T-NNNN` branch produce a result nobody can review, and
untangling it is manual work. Wait for that session to finish, or stop it from the board,
and only then decide.

**A task listed as `running` that nothing is running.** A session record names the board
that started it by pid, and the OS hands a pid on. If that pid is alive in somebody else's
hands and the board's identity token cannot say whose — a record from before the token
existed, an unreadable `BRIEFBOARD_HOME`, a machine whose process table will not be read —
the record stays `running` for ever. Nothing clears it by itself, deliberately: a record
wrongly called stale is how a second agent is sent onto a branch that already has one.

That one is yours to decide, and there is a command for it rather than an edit of
`.briefboard/sessions/registry.json`:

```bash
AGENTBOARD_ROOT=/path/to/shared/checkout node tools/task.mjs release-session T-0007
```

It prints what it would release — the board pid the record claims, what the token said and
why it could not decide, and the log — and writes nothing. Read that, satisfy yourself that
no agent is running, and repeat it with `--confirm`. It refuses outright when the token
says the board IS alive, and it deletes nothing: the record ends as `interrupted`, so
`sessions` still shows the run that happened. Never confirm it to make a card look tidy —
the whole reason the record is still there is that the machine cannot tell whether an agent
is at work on that branch, and you are the one saying it is not.

A session listed as `interrupted` is not running: it went down with the board that started
it, and nothing was restarted. Read its log (the last column of the output) to see how far
it got, then treat the task as you would any other — hand it to a worker, or put one back
on the card with `node tools/task.mjs resume T-0007`, which is the **Resume the work**
button on that card in In Progress (T-0333). `resume` writes no status and needs none: the
task is already `in_progress`, which is where it belongs, and the command refuses while a
session is genuinely running. The state of the task in `doc/backlog.md` is what says where
the work stands; the session record only says what happened to the process.

Continue that work instead of starting it over: a new session re-reads the
protocol, the briefs and the same files from zero. What the log and the branch
already show goes into its prompt, so it picks up rather than repeats.

**Do not move the card to `ready` to re-dispatch it.** That transition does not exist and
should not be forced: `ready` claims nobody has started the task, which the branch
contradicts. A session that died and left work standing is what `resume` is for; a round
you are abandoning is `cancelled` plus a new card.

`exited` is a session that finished on its own — the same as `interrupted` as far as
launching a worker goes.

While a worker runs, `doc/backlog.md` in the shared checkout carries its uncommitted
status change. That is the normal, intended state — not a sign that something broke.
Commit it yourself, separately from merging the worker's branch, so the history stays
readable: one commit for "T-0007 -> in_progress", another for the merge.

### 5. Review (review → done | in_progress)
When the worker moves a task to `review`:
- run the tests and do a code review against the acceptance criteria from the brief;
- review failed → return it with `node tools/task.mjs status T-0007 in_progress`
  and add your comments to the task description (section `### Review comments N`);
- review and tests passed, branch merged into main →
  `node tools/task.mjs status T-0007 done`.

**The review record.** A status says the card was accepted; it cannot say *which* criterion
was satisfied, which was not, and what any of that rested on. Read the record before you
accept — `node tools/task.mjs review-record T-0007` names the criteria with no row, the
verdicts resting on no evidence at all, and the rows gone stale under a brief edited after
they were written. One command, the same discipline as `sessions` before a dispatch. Then
write rows where they are worth writing:

```bash
node tools/task.mjs review-record T-0007 --criterion 3 --verdict insufficient-evidence \
  --reasoning "The report claims the suite is green and names no run." \
  --evidence report:T-0007
```

A verdict is one of `satisfied`, `not-satisfied`, `insufficient-evidence` — the third is the
one a prose verdict has never been able to express. Evidence is a typed reference to
something briefboard already holds, and **the epistemic class comes with the type**: `report`
and `user` are REPORTED, `session`, `git` and `artifact` are OBSERVED, `ai` is AI_INFERRED.
There is no field in which a reviewer could promote a REPORTED thing to an OBSERVED one, and
that is the property the whole record rests on. The format is in `agents/PROTOCOL.md`; where
it and this section disagree, the format wins and this text is the one that is wrong.

**A reviewer that did no per-criterion work writes nothing.** The read then says `T-0007 has
NO review record`, which is true and is exactly the visibility the record was built for.
Writing `insufficient-evidence` on every row in order to have a record is worse than having
none: it makes the absence unmeasurable. The record is offered, not required — `done` is not
gated on it, and a card accepted with no rows is accepted.

**Raising a deadline** is allowed only if "what do we stop noticing?" answers "nothing": a
measured number bounding an outside circumstance, never one that buys a green test (T-0138).

**Your verification run needs no check before it, and neither does a worker's.** Since
T-0428 a full suite takes the machine's turn by itself and a second run waits, so there is
nothing to look for first — start the run. **Do not put the old convention back into a
dispatch prompt**: telling a worker to check `Get-Process node` for a running `test-run.mjs`
and wait rather than race is wrong in both directions, because a process listing answers
about the past. It makes a worker wait for a run that ended a second before it looked, and
tells it the machine is free when a run is about to start a second after.

What you and your workers will see instead is a notice, repeated every fifteen seconds and
naming the pid it waits for:

```
briefboard: waiting for the full test run already in flight on this machine —
pid 41234, running 87.4s in D:\projects\sample\.claude\worktrees\agent-example.
1 run ahead of this one; waited 12.5s of at most 1800.0s (T-0428).
```

That is the queue and not a hang; it needs no intervention. **`Starting ANYWAY` is the line
that matters to a review**: after half an hour a waiter gives up and runs beside the holder,
so a report whose log carries it was not measured alone, and a failure in a file that branch
does not touch is not evidence. Send it back to be re-run alone rather than reading it as a
regression.

Your own runs are in that queue with the workers', so a wave's testing and your verification
serialise against each other. Whether that changes how you size a wave is your call — the
cost is wall clock, and what it buys is that no result in the wave was manufactured by
another run.

### 6. Cancellation
If after refinement the task is not needed or the bug was not confirmed:
`node tools/task.mjs status T-0007 cancelled` — and add one line to the description with the reason.

**A task absorbed into another one is `cancelled`, not `done`** — under its own number
nothing was reviewed and nothing was merged — with a line naming the host that shipped it.

**Give it `depends` on that host the moment you absorb it** (`node tools/task.mjs depends
T-0184 T-0182`), or the board shows it abandoned while its work is being done.

### 7. Maintenance: worker worktrees
Every worker works in its own git worktree, and nothing removes them by itself — they
pile up, one per task. Measured in this repository on 2026-08-14: 86 entries in
`git worktree list`, 119 MB in `.claude/worktrees`. Harmless in itself (the directory is
gitignored, and neither the board nor the tests read it), but it grows linearly with the
number of tasks and makes `git worktree list` unreadable exactly when you need it — when
working out who is working where.

**Stop the worktree's detached boards before you remove it.** A board started with
`briefboard serve --detach` inside a worktree does not go down with that worktree, and it is
right that it does not — detaching is what the mode is for, and the board is holding whatever
agent sessions it started. Measured on 2026-08-25: seven such boards were still running more
than a day after the cards that started them had merged and their worktrees had been deleted.
They shut down cleanly once they were found, so nothing was lost; what it cost was an
afternoon of finding them with `netstat`.

```bash
briefboard status                       # in the worktree, BEFORE removing it
briefboard stop --pid 12345             # each board it lists
```

**In a checkout of briefboard itself, spell these `node bin/briefboard-init.mjs status` and
`node bin/briefboard-init.mjs stop --pid 12345`**, and the `--all-projects` pair below the
same way. Exactly one of the two spellings works where you are standing: `package.json` maps
the `briefboard` name to `bin/briefboard-init.mjs` and ships no `bin/briefboard.mjs`, so in a
checkout the bare name does not resolve, while an installed project has the name and no
`bin/` directory at all — `init` copies `server/`, `tools/`, `ui/` and `agents/`, and not
that one. The short form is written for the installed reader and is **not** a mistake to
correct (CONTRIBUTING.md, "What this checkout is not"); it cost four workers in this
checkout a rediscovery each before it was written down here (T-0541).

**And when somebody skips that step, this is how the board is found.** The registry a board
files itself in is briefboard's own directory, not the worktree's, so it survives the removal
and one command lists every board on the machine with the project each of them serves:

```bash
briefboard status --all-projects        # from anywhere; a removed project is marked
briefboard stop --pid 12345 --all-projects
```

Run it when a wave of workers has finished, or whenever a machine feels busy. A board whose
project is gone is named as such in the listing, together with the exact command that stops
it. `stop` still refuses to guess: without `--all-projects` a pid belonging to another project
is refused rather than acted on, and the refusal names the project and the command.

Right after you merge a worker's branch and set the task to `done`, remove that worker's
worktree — but only when ALL THREE conditions hold, not two of them:

1. the branch is fully merged into `main`: it appears in `git branch --merged main`;
2. the working directory is clean: `git -C <path> status --porcelain` prints nothing;
3. nothing is working in it: the entry is not marked `locked` in `git worktree list`,
   `node tools/task.mjs sessions` reports no `running` session for its task, and you have
   dispatched no worker that could be inside it.

```bash
git worktree list                                    # is <dir> marked "locked"?
node tools/task.mjs sessions                         # anything still "running"?
git branch --merged main                             # is task/T-0007-slug there?
git -C .claude/worktrees/<dir> status --porcelain    # empty?
git worktree remove .claude/worktrees/<dir>
git branch -d task/T-0007-slug
```

**Conditions 1 and 2 do not imply condition 3**, which is why it is on the list and not in a
sentence beside it. A worker dispatched a minute ago has a branch that still points at
`main`, so it is trivially "fully merged", and has written nothing yet, so its directory is
"clean": both pass while the worktree is in active use, and the emptier it is the more it
looks like the stale ones. Measured on 2026-09-07, in a sweep run under this very section:
28 stale worktrees removed and a 29th attempted — the live worktree of the worker then
running T-0522, whose branch appeared in `git branch --merged main` and printed nothing for
`status --porcelain`. Only the `locked` flag refused the removal.

**Condition 3's three parts cover different worktrees, and no one of them covers all**, so
it is worth being exact about what each is good for:

- `locked` is a **backstop, not a test**. Whatever created the worktree sets it — not any
  check of yours: a dispatched subagent's carries `locked claude agent … (pid N)`, which
  `git worktree list --porcelain` prints in full, while one you made yourself with
  `git worktree add` carries nothing at all. It refuses a removal you should not have
  attempted. It never tells you that a removal is safe.
- `node tools/task.mjs sessions` answers for the sessions the **board** started and for no
  others — it reads `.briefboard/sessions/registry.json`. So it speaks for
  `.briefboard/worktrees/T-NNNN` and is silent about `.claude/worktrees`: measured on
  2026-09-07, two dispatched subagent workers were running in this repository at the time
  and appeared nowhere in its output.
- which workers you dispatched, no command answers. You dispatched them, so you are the one
  who knows.

The three conditions are **necessary**. What makes them sufficient is the moment you check
them in: between the last check and `git worktree remove` you can dispatch a worker into a
directory you have just called idle, and no better command closes that window — the
ordering does. Sweep when you are dispatching nobody, and never in the middle of a wave.

**That is a rule about timing, not a reason to keep them.** Once the wave is finished, a
worktree whose task is `done`, whose branch is merged, that carries no lock and has no
session running is exactly the case this section exists for: remove it, and remove the next
one. The alternative is the 86 entries and 119 MB above, and a `git worktree list` you
cannot read at the one moment you need to.

If `remove` refuses because of uncommitted changes, find out what those changes are — do
not force it. `--force` throws away the only copy of work the worker may not have
committed, and the review you just did says nothing about files it never showed you.

Periodically — a good moment is when no worker is running — run:

```bash
git worktree prune
```

It only drops registry entries whose directory has already disappeared, so it never
deletes work and is safe at any time.

Never remove a worktree whose branch is not merged: that is unmerged work, and once the
directory is gone only `git reflog` can bring it back, if it can at all. Never touch a
`locked` entry either (`git worktree list` marks them): it was locked for a reason, and
unlocking it is a separate, deliberate decision — not a step in a cleanup.

The same rules cover the agent-session worktrees under `.briefboard/worktrees/T-NNNN`:
the result of the session's work lives there until its branch is merged. Nothing in
briefboard removes either kind of worktree automatically, and nothing should — a tool
that deletes working directories on its own will one day delete the one that mattered.
The decision to delete is a human one.

A one-off sweep of the worktrees already accumulated is your job as well, under the same
three conditions and one entry at a time. Condition 3 is what makes a sweep safe, and the
timing above is what makes condition 3 worth checking at all: a sweep run in the middle of
a wave is checking a fact that stops being true while it works.

## Hard rules
- You are the only one who sets the `open`, `ready`, `done`, `cancelled` statuses.
- Never launch a worker on a task whose session `tools/task.mjs sessions` reports as
  `running` — see §4. This is not a recommendation.
- Do not edit others' briefs retroactively after `ready` — create the next brief (T-NNNN-02).
- All records go through `tools/task.mjs`, except the contents of briefs and descriptions.
- Before EVERY commit, verify you are on the expected branch
  (`git branch --show-current` → `main`): a worker that failed to isolate could have moved the HEAD
  of the shared checkout onto its own branch, and your commit would land in the wrong place.
- Do not commit to the shared checkout while a worker is active that is not confirmed to be
  in its own worktree (`.claude/worktrees/…`). When launching workers in parallel,
  make sure each one isolates itself.
- Merging worker branches into main is done only by the orchestrator and only sequentially.
- A worktree is removed only under all three conditions from §7 (branch merged into `main`,
  a clean working directory, AND nothing working in it); never with `--force`, never for an
  unmerged branch, and never for a `locked` entry. The first two are satisfied by a worker
  that has not committed yet, which is why the third is on the list.
