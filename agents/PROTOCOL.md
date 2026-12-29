# PROTOCOL.md — file format contract

This document is the single source of truth about the format. Any agent (orchestrator, worker)
must follow it when writing to `doc/backlog.md` and `doc/brief/`.

## 1. The doc/backlog.md file

Each task is a section that starts with a level-two header of strictly this form:

```
## T-0007 · Critical · Short task title
- type: feature
- status: ready
- created: 2026-07-23
- closed: —
- briefs: T-0007-01, T-0007-02
- labels: ui, docs
- depends: T-0005, T-0006

Free-form task description in markdown. May be multi-line,
contain lists, code, etc. Ends at the next `## T-...`.
```

### Fields

| Field      | Values                                                                |
|------------|-----------------------------------------------------------------------|
| `T-NNNN`   | ID — a continuous sequence, 4 digits with leading zeros. Never reused, and the sequence spans the archive as well (see §1a): the next ID is one past the highest in `doc/backlog.md` **and** `doc/backlog-archive.md`. |
| `Blocker\|Critical\|Major\|Medium\|Minor` | Priority in decreasing order of urgency: Blocker blocks everything, Critical is critical, Major is important, Medium is normal medium urgency, Minor is low. Set at creation with `add --priority` and changed afterwards with `tools/task.mjs priority` — any value may follow any other, and the change appends a line to the description under `### Priority changes` rather than adding a field (T-0302). |
| `type`     | `feature` \| `bug` \| `external`. `external` is work owned by a third party — access, keys, an answer from the client, someone else's release: we cannot schedule it, we can only wait for it. Anything unknown or missing reads back as `feature`. |
| `status`   | `backlog` \| `open` \| `ready` \| `in_progress` \| `review` \| `done` \| `cancelled` |
| `created`  | Date and time of creation, `YYYY-MM-DD HH:MM:SS` (machine local time). Earlier versions wrote the date alone, so `YYYY-MM-DD` is accepted as well; anything else is an error. |
| `closed`   | Date and time of completion/cancellation, same two shapes as `created`; while not closed — the `—` character. Set in exactly the closing statuses: `done` and `cancelled` carry a date, every other status carries `—`. `tools/task.mjs validate` checks both directions (T-0170). |
| `briefs`   | Comma-separated list of brief IDs; if there are no briefs — empty. An entry that is not shaped `T-NNNN-NN` is dropped by `parseBacklog` and would be gone from the file on the next save, so `tools/task.mjs validate` reports it (T-0392). |
| `labels`   | Comma-separated list of the user's own labels, in the order written. **Optional line: written only when the list is non-empty**, so a task with no labels has no `labels` line at all. Set it with `tools/task.mjs labels` or from the card's dialog. The set of labels is **implicit**: there is no registry and nothing declares them — a label exists while some task carries it, and the last task dropping it is what makes it disappear. Names follow the rules below. |
| `depends`  | Comma-separated list of task IDs this task cannot start before. **Optional line: it is written only when the list is non-empty**, so a task with no prerequisites has no `depends` line at all. Set it with `tools/task.mjs depends`. |
| `profile`  | The run profile of this task's agent sessions — one value out of the list the USER declares in `BRIEFBOARD_PROFILES`. **Optional line: written only when non-empty**; empty means "as usual", i.e. the first declared profile. Set it with `tools/task.mjs profile`. briefboard never interprets the value: it checks that it is in the declared list and substitutes it into the command template as `{profile}`, exactly as it does `{id}`. What a profile *means* — a model, a reasoning level, another agent — belongs to whoever wrote that template. A value outside the list does not start a session at all. |
| `reworked` | How many times this task was sent back from `review` for another round — a non-negative integer (T-0348). **Written by the board and the CLI, never by hand**: whoever performs a transition OUT of `review` records it, so `review -> in_progress` adds one and `review -> done`/`cancelled` stamps the count the task was closed on. **Optional line, and its absence is meaningful**: no line at all means this backlog never recorded the task's exit from review, which is not the same statement as `- reworked: 0` ("it left review, having never been sent back"). That is why a task accepted on its first review carries an explicit `0` rather than no line. The round a task is on is this number plus one; with no line recorded it is approximated by counting `### Review verdict` headings instead, which over-counts a verdict amended in place — the approximation this field exists to replace. A value that is not a non-negative integer is read as no record. |

### Label names (T-0279)

A label is trimmed, and the empty string is not a label. It may not contain a comma — that is
the list separator — nor CR/LF, which would end the `- labels:` line exactly as a newline in a
title ends the header line. It is at most **32 characters**, and one task carries at most
**8 labels**, which is what keeps a card's label row bounded — measured at the board's 220px
column, eight short names take three lines and nothing on the card is pushed out of sight,
while an unbounded list would be a card no longer readable, and a bad request could make one.
A name repeated within one task is collapsed, keeping the first occurrence.

Everything else is allowed — spaces inside a name, non-Latin letters, emoji. This is the
user's own vocabulary and the format has no reason to have an opinion about it: the
`product` / `internal` pair every task in briefboard's own backlog carries (T-0280) is that
repository's own convention, not part of this format, and nothing in the tooling knows those
two names.

Names are compared **as written, case-sensitively**: `ui` and `UI` are two different labels.
Folding case was considered and rejected — it needs a canonical display spelling and a rule
for which of two spellings wins, and what actually keeps them from diverging is the card's
editor offering the labels already in use, so typing a new one is a deliberate act.

The reader is lenient and the writers are strict: `parseBacklog` drops a name breaking these
rules rather than fail, while `tools/task.mjs labels` and the endpoint below refuse the call.
`tools/task.mjs validate` reports a hand-written line that breaks them, and reports nothing
else about labels — with an implicit set there is no such thing as an unknown label, and a
"this one looks like that one" warning would fire on every genuinely new one.

### The shape of a field line (T-0097)

A field is a line `- name: value` at the very start of the task, before the first non-blank
line that is not field-shaped. The name is lowercase: it starts with a Latin letter `a-z` and
continues with letters, digits, `_` and `-` (`due_date`, `sprint-2` are valid names; `Owner`,
`2`, `_owner` are not). The leading letter is what keeps an ordinary markdown bullet — `- 2:
list item` — out of the fields: it stays description text. The value is everything after the
colon, trimmed, and may be empty.

Anything not of that shape is description, and this boundary is the same for the parser, the
escaping rules below and `tools/task.mjs validate`.

### Unknown fields (T-0095)

The table above is the whole set of fields briefboard understands. A `- key: value` line
carrying any other key is kept, not dropped: it is read as it is written (trimmed, never
interpreted) and written back after the known fields, in the order it appeared. A repeated
key behaves like a known one — the last line wins, at the position of the first.

This exists for compatibility between versions, in both directions. briefboard versions read
each other's files: before this rule, a version that did not know a field silently deleted it
on the first save — measured on `- depends:`, which a downgrade from 0.2.0 to 0.1.x erased
from every task, taking the dependency graph with it. Preserving unknown lines makes each
future field addition non-destructive.

This is **not** an invitation to invent fields. The format contract is this document: a field
nobody here defines is invisible to the CLI, to the board and to `validate`, and no tooling
will ever act on it. Adding a real field means adding it here first.

### The preamble (T-0167)

Everything above the first `## T-NNNN` header is the **preamble** — the region the format
leaves to the file's owner. Anything markdown allows may stand there: a title, a note to
whoever opens the file, a link to the project's own conventions, a badge.

It is preserved verbatim by every write. briefboard reads it back as it stands and writes it
out unchanged — never normalized, never reordered, never added to — so a header a human typed
survives the CLI and the board, and a file whose preamble is empty stays that way. The one
part of that region the format owns is the blank line separating it from the first task: the
writer puts exactly one there, however many you left.

The built-in head — `# Backlog` and a comment naming this document — is written in exactly one
case: there is no file yet. Creating a backlog gives you that head; delete it later and
nothing puts it back.

Nothing in the preamble is interpreted, with one boundary that matters: the region ends at
the first line that is a task header, so a `## T-0007 · …` line written there is not prose in
the preamble but the first task. `doc/backlog-archive.md` (§1a) follows the same rule, with
its own default head.

## 1a. The doc/backlog-archive.md file

The same format, holding tasks that are `done` or `cancelled` and nothing else. Tasks get
there only through `tools/task.mjs archive`, which moves **every** closed task out of
`doc/backlog.md` in one go; nothing is ever moved back and nothing writes to the file
afterwards. That is safe because the two statuses are terminal: an archived task has no
transition left, so there is no second file to keep in sync.

It exists because the backlog is read whole by agents, and closed tasks are most of it: in
this project's own repository 64 of the 78 tasks in `doc/backlog.md` are closed, 307 KB of a
335 KB file — some 89k tokens of context to learn what 14 live tasks say. After archiving,
reading the backlog costs about 7k. It fills up again: 147 tasks are already in the archive
from the previous run.

What follows from it, and is not negotiable:

- **The board shows the archived tasks exactly as before.** It reads both files and merges
  them. Tokens are spent by what reaches an *agent*; the board runs on the server, where
  there is no agent — so archiving may cost the human nothing. Done and Cancelled go on
  being filled, and `/api/board` returns the identical JSON for those tasks.
- **IDs span both files.** The next ID is one past the highest in either, so archiving cannot
  reissue one. Without this, moving out T-0001…T-0140 would make the next `add` hand out
  T-0001 a second time, and two tasks would share `depends: T-0001` and
  `doc/brief/T-0001-*.md` — silent, and unfixable weeks later.
- **`depends` may cross the border**, and an archived prerequisite counts as satisfied like
  any other closed one.
- **Every writing command refuses an archived task by name** — `status`, `note`, `depends`,
  `labels`, `profile`, `brief`, `link` — saying that it is archived, not that it does not exist. `note` on a
  closed task is accepted while the task is still in the backlog; once archived it is not.
- **`tools/task.mjs validate` checks both files** and reports an ID present in both, plus
  anything in the archive that is not `done`/`cancelled`.
- **A version that does not know about the archive is safe with it, but not with the IDs.**
  It never writes the file, so an archive cannot be damaged by an older briefboard — but its
  `add` counts only the backlog and will repeat an ID (measured). `validate` catches that on
  the next run; the fix is to run a current version.

### Dependencies

- A prerequisite counts as satisfied in `done` **and** in `cancelled`: a cancelled task
  will never arrive, and a dependent blocked forever is worse than a visible one built on
  a cancelled premise (the board marks such a dependency distinctly).
- An unsatisfied prerequisite blocks exactly one transition: `ready → in_progress`.
  Refining and briefing a task whose prerequisite is still open is normal — that is often
  where the dependency is discovered. `tools/task.mjs status ... --force` overrides the
  block with a loud warning; there is no silent bypass.
- A task must not depend on itself, on a task that does not exist, or in a cycle of any
  length. `tools/task.mjs validate` reports all three, and the `depends` subcommand refuses
  to write such a list in the first place.
- Those three are broken **references**. An entry `parseBacklog` cannot read at all — say a
  hand-written `- depends: T-007`, three digits — is a broken **spelling**: the reader drops
  it and the next save writes the task without that prerequisite, so `validate` reports it
  too, in its own separate message (T-0392).
- Waiting for something outside the project is modelled the same way: file the wait as a task
  of type `external` and depend on it. There is no `blocked` status and no free-text
  "blocked: reason" field — a status would drag the task out of the phase it is really in
  (a blocked task can sit in `ready`, `in_progress` or `review`), and prose is invisible to
  the dependency graph, cannot be closed, and goes stale silently. Do not move a task to
  `in_progress` to signal that it is waiting: the board would show active work where there
  is none (T-0092).

### Lifecycle (allowed transitions)

```
backlog ──▶ open ──▶ ready ──▶ in_progress ──▶ review ──▶ done
   │          │        │            │             │
   └──────────┴────────┴────────────┴─────────────┴──▶ cancelled
                                        review ──▶ in_progress (review failed)
                                        open ──▶ backlog (put back down)
```

- `backlog` — the task is only recorded.
- `open` — discussed, decision made, all forks worked through. This is the one step that can be
  taken back (T-0141): `open → backlog` puts a card pulled in by mistake — or one whose answer
  turned out to be "not now" — back where it came from, instead of forcing the choice between
  refining it and burying it in `cancelled`. It closes nothing and erases nothing: the briefs,
  the description and every question and answer stay as they are, so reopening the task later
  costs no second briefing. There is deliberately no way back out of `ready` — past a written
  brief the task has cost something, and undoing that is a different decision.
- `ready` — a brief is written (the `briefs` field is non-empty — mandatory).
- `in_progress` — the worker implements.
- `review` — the orchestrator reviews and runs the tests. A review session may be started on a
  task already here (T-0122): it reads the branch's diff and the briefs, runs the tests and
  appends a `### Review verdict` section to the description. It sets **no** status — `done`
  least of all — and it merges nothing: the verdict prepares a human's decision, it is not one.
  Unclear briefs or a diff it cannot judge are handled by the same questions protocol as
  everywhere else: a `### Session questions` section, and the task stays in `review`.
- `done` — review and tests passed, the task is merged into main. Set `closed`. The board's
  **Accept** button sets it too (T-0148), and only after checking that the task's branch is in
  the checkout's history: the merge itself is never the board's to make.
- `cancelled` — the task is cancelled or the bug was not confirmed. Set `closed`.

**A status is a claim, and the board checks it (T-0159).** Every status here is written by the
agent whose own work it describes, so a status and what actually happened can part ways — and
have: a worker that committed and died before writing `review` left a card reading `in_progress`
over a finished branch (T-0118), and a session with no permission to write wrote nothing at all
and exited cleanly (T-0107). The board's watchdog compares each status against what git has
(is there a branch, does it carry commits, is it merged) and against its own session registry
(is that process still alive), and **marks the card where the two disagree** — a task in
`in_progress` whose session is over and whose branch has commits, a task in `review` with no
branch, a task in `done` whose branch never landed. It reports and nothing more: it writes no
status, so nothing in the table above changes, and a discrepancy is for a human to resolve.
Agreement is never announced. What this means for you as an agent is only this: **write the
status the moment the work is done** — a status you never wrote is now visible as a status you
never wrote.

### Escaping in the description

The description is free-form markdown, but two kinds of line inside it would be read back as
backlog structure rather than as text. Those are stored with a leading backslash:

- `\## ...` — any line that starts with `## `. Unescaped, the parser takes it for the next
  task's header: this description is split in two and a phantom task appears (T-0040).
- `\- key: value` — a field-shaped line in the *leading* field zone of the description, i.e.
  before the first non-blank line that is not field-shaped. Unescaped, it becomes one of the
  task's own fields and silently rewrites its status, type or dates (T-0080). Past that zone
  a `- note: ...` bullet is ordinary text and is stored as it is written.

Both are applied on write and removed on read by `server/parser.js`
(`serializeBacklog`/`parseBacklog`), which the CLI and the server share — working through
`tools/task.mjs` or the board you never see the backslash and never have to think about it.

When editing `doc/backlog.md` by hand (writing rule 1 allows that), leave those backslashes
alone: removing one changes what the file means, and adding one the two rules above do not
call for leaves a literal backslash in the description text.

Known, accepted trade-off: description text that literally begins with `\## ` or with
`\- key: value` loses one leading backslash per write-read round-trip.

### The review record (T-0384)

The statuses say a task was accepted. They cannot say **which** acceptance criterion was
satisfied, which was not, which had insufficient evidence, and what any of that rested on.
The review record is the part of the format that can, and it is deliberately the smallest
thing that can: a per-criterion row, in the card's own description, written by one command.

A record is a `### Review record N` section of a description, carrying one fenced ` ```json `
block per row. `N` counts review rounds, not rows: a second round opens `### Review record 2`
rather than growing the first, because a task returned for rework comes back with different
code behind it. The heading may be labelled — `### Review record 2 — after rework` is still
record 2 — by the same rule the worker-report heading follows.

```json
{
  "brief": "T-0007-01",
  "criterion": 3,
  "hash": "6634e404",
  "verdict": "insufficient-evidence",
  "reasoning": "The report claims the suite is green and names no run.",
  "evidence": [
    { "type": "session", "ref": "s-42" },
    { "type": "artifact", "ref": "server/parser.js", "at": "8e15072" }
  ],
  "reviewed": "2026-08-26 14:37:49"
}
```

**A criterion is addressed by `(brief, criterion)` and checked by `hash`.** `criterion` is the
1-based position of the checkbox under the brief's acceptance-criteria heading; `hash` is the
first 8 hex digits of the SHA-256 of that criterion's text with whitespace collapsed. A brief
is frozen once its task is `ready` (§3), so the pair is stable in normal use. The hash is what
makes the abnormal use visible: when somebody edits a brief anyway, a row whose hash no longer
matches reads as **stale** — "this criterion changed after it was reviewed" — and its verdict
is not reported at all, because it was a judgement about text that no longer stands. It is a
change-detector, not a security boundary: a person who can edit the brief can edit the record
beside it.

**`verdict` is one of `satisfied`, `not-satisfied`, `insufficient-evidence`.** The third is the
reason the record exists. It is the state a control surface must be able to hold, and before
this section it was either absorbed into a paragraph or not said.

**`evidence` is a list of typed REFERENCES to things briefboard already holds — never copies.**
The epistemic class comes with the type and is never written down:

| type | points at | class |
| --- | --- | --- |
| `report` | a `### Worker report` section on this card | REPORTED |
| `session` | a session record — its id, its exit code, its log | OBSERVED |
| `git` | a branch, a merge, a worktree state | OBSERVED |
| `artifact` | a path, in `ref`, with the commit it is read at in `at` | OBSERVED |
| `user` | a statement by a person | REPORTED |
| `ai` | a model reading, with its audit record | AI_INFERRED |

A row has no field for a class, so "reported" cannot be promoted to "observed" by whoever is
typing; a `"class"` key put into a block by hand is preserved like any unknown field and
changes nothing about what is read. A type this version does not know reads as `UNKNOWN` and
is never treated as observed.

**Rows are only ever appended.** `tools/task.mjs review-record` adds a block and rewrites none
that are already there, so a record written by a version that knows a field this one does not
survives a read-write cycle byte for byte — §"Unknown fields" applied to a section instead of
to a field line. A block this version cannot parse is counted and reported, never skipped.

Three things the record deliberately does **not** do, each of which would have been easy:

- **No model writes a row.** An `ai` reference points at an audit record; it is not a verdict.
  Model output does not enter a card's factual state, and there is no route, endpoint or flag
  by which it could.
- **`done` is not gated on a complete record.** What the record does instead is make the
  absence visible: `review-record T-0007` says how many criteria have no row, and which
  reviewed ones rest on no evidence at all. A decision reached with no evidence is allowed and
  is recorded as such — which is the point, since today it is indistinguishable from one
  reached with evidence.
- **The checkboxes in the brief are never ticked.** The brief states what was asked, the record
  states what was found, and writing the second into the first destroys the first.

## 2. The doc/brief/ folder

- File name: `T-NNNN-MM-slug.md`, where `T-NNNN` is the task ID, `MM` is the number of the
  brief within the task (01, 02, ...), and `slug` is a short Latin-letter name with dashes.
  `MM` only ever grows — `brief` takes one past the highest the task links — so a gap is
  possible and harmless: the number is a label, not a position in the list.
- One-to-many relationship: a task may have several briefs.
- The brief ID (`T-NNNN-MM`) must be added to the task's `briefs` field. For a file the tool
  creates, `tools/task.mjs brief` does it. For a file that already exists — written by hand,
  recovered, brought in from elsewhere — it is `tools/task.mjs link T-NNNN-MM`, which refuses
  an id no file answers to. Neither the field nor the file is edited by hand to make the two
  agree: a brief nobody links is invisible to the numbering, and that is how two finished
  briefs were once overwritten (T-0264, T-0267).
- The first line of the brief is the header `# T-NNNN-MM · Brief name`.

Brief template:

```
# T-0007-01 · Brief name

## Context
Why we do it, links to the discussion.

## Solution
What exactly we do, architecture, interfaces.

## Scope
What is in / what is out.

## Acceptance criteria
- [ ] item 1
- [ ] item 2
```

## 3. Writing rules

1. **Preferably** use the CLI: `node tools/task.mjs ...` — it guarantees the format,
   continuous IDs, and atomic writes. Editing the markdown directly is allowed, but then the
   agent is responsible for exactly following the format above.
2. Only one agent writes the file at a time. The orchestrator is the only one who changes
   the `backlog/open/ready/review/done/cancelled` statuses. The worker changes only
   `ready → in_progress` (took the task) and `in_progress → review` (submitted the task).
   A worker isolated in its own git worktree still writes those two transitions — and any
   task it files — to the backlog of the SHARED checkout (`AGENTBOARD_ROOT`), never to the
   copy inside its worktree: the board reads the shared file, and a status hidden in a
   branch until merge is a status nobody can see (T-0079). A worker's branch therefore
   contains no changes to `doc/backlog.md` at all. Its report goes to that same shared
   backlog through `tools/task.mjs note <id> --section "Worker report" --text -`, which
   appends a section to the description (and adds to it on a repeat call) without touching
   anything already written there — an isolated agent cannot edit that file any other way,
   and nothing in a description may be lost to a write meant to add to it (T-0098).
   Three headings are the exception and never merge: `Session questions` and `Answers` are
   correspondence — it is chronological, so each call opens a new section at the end and the
   order of the two says whose turn it is; `Review verdict` joins them because a task returned
   for rework comes back with a different branch behind it, so a second verdict merged into the
   first would present a judgement of the old code as the current one (T-0122). `Worker report`
   is one document that later calls add to (T-0114). The rule belongs to the heading, not to a
   flag the caller must remember.

   The report's heading is `Worker report` and nothing else — an older backlog may still carry
   the Russian `Отчёт воркера` from before the "English in code and GitHub docs" rule, which
   the tooling reads but never writes. `tools/task.mjs show` leaves both out of the description
   it prints (T-0161): a report is the bulk of a long-lived task and none of its statement of
   work. It never does so quietly — the JSON then carries an `omitted` field naming how many
   sections were dropped and the `--full` flag that prints them. Everything else — the
   statement, the refinement decisions, `Session questions`, `Answers`, `Review verdict` — is
   printed as before. The board is unaffected: it shows descriptions whole.
3. Never delete tasks from the file — only the `cancelled` status. Moving a closed task to
   `doc/backlog-archive.md` with `tools/task.mjs archive` is not deleting it: it stays in the
   same format, in a git-tracked file next door, and on the board.
4. Completed (`done`) tasks stay in place in the file — sorting is done by the UI. They leave
   it only when a human runs `tools/task.mjs archive` (§1a); closing a task never moves it by
   itself, because a card that vanishes from under your hands is a bad surprise.
5. Dates are always the actual current moment, written in the shape the field table gives —
   never a guessed or back-dated one.
6. **The exceptions** — `ui/index.html` may reach `doc/backlog.md` directly, bypassing the
   CLI/orchestrator, but only through these fifteen narrow server endpoints (four of which
   write nothing to the backlog at all). The count is not prose: briefboard's own tests hold
   it, and this list, against `TASK_ACTIONS` in `server/server.js`, because both had gone
   stale twice (T-0331).
   - `POST /api/task/:id/cancel` (T-0017) — drag & drop a card onto the Cancelled row, and
     only for a single transition `backlog`/`open` → `cancelled`. The server itself verifies
     that the task's current status is indeed `backlog`/`open` before changing the file.
   - `POST /api/task/:id/open` (T-0075) — drag & drop a card from the Backlog column into the
     Open column, and only for a single transition `backlog` → `open`. The server itself
     verifies that the task's current status is indeed `backlog` before changing the file, and
     leaves `closed` untouched (`open` is not a closing status). The briefing session follows
     this transition only for a task with **no** briefs (T-0141): one that already has a brief
     is coming back up out of the backlog, and paying an agent to write a second brief over the
     first is not what the drop asked for — the answer is then `session: "briefed"` and nothing
     is spawned. Starting one anyway is the separate `/briefing` action below.
   - `POST /api/task/:id/backlog` (T-0141) — drag & drop a card from the Open column back into
     the Backlog column, and only for a single transition `open` → `backlog`. It exists because
     the only route out of `open` a board used to offer was `cancelled`, which is terminal, so
     shelving a task meant burying it. It writes one field: `closed` is untouched (neither end
     of the move is a closing status) and the description is not rewritten at all, so the briefs
     and every question and answer stay exactly as they were — the "needs answer" marker simply
     goes out, because `backlog` is not one of the statuses that can be answered from. A briefing
     session still running on the card is stopped, through the same stop path as
     `POST /api/session/:id/stop` and after the write, never before: a refused transition costs
     no session, and a kill that finds nothing to stop is reported in the answer rather than
     allowed to undo the transition.
   - `POST /api/task/:id/brief-draft` — prepare a first brief by hand on a local board.
     Preview writes nothing. Save creates and links a new first brief, moving a backlog
     task to open without starting an agent. Approve moves an open task to ready after
     checking the reviewed revision, linked file, session and dependencies. A blocked
     task can keep its saved brief and come back for approval when the work is unblocked.
   - `POST /api/task/:id/briefing` (T-0141) — the "start the briefing session" button in the
     card's dialog. It is **not** a transition and it writes nothing: the task must ALREADY be in
     `open` (anything else is 409, an unknown id 404), and all it does is start the briefing
     session. It is what the drop above no longer does by itself — for a brief that has gone
     stale, a session that died before writing one, or a task whose brief needs a second look
     after coming back up. With `BRIEFBOARD_SESSION_CMD` unset the answer is `session: "disabled"`
     and the board offers no button at all.
   - `POST /api/task/:id/start` (T-0084) — drag & drop a card from the Ready column into the
     In Progress column, and only for a single transition `ready` → `in_progress`. The server
     verifies the current status itself and applies the dependency gate of point "Dependencies"
     above through the very same `blockingDependencies()` the CLI uses: a task with unfinished
     prerequisites is refused with 409 naming each blocker and its status, and the file is not
     touched. There is deliberately no `--force` counterpart here — overriding the gate stays
     a CLI act. This is also the transition that may start the worker session, isolated in its
     own git worktree — and the one place where a failed session DOES undo a transition
     (T-0325): a dispatch that never reached a registered session restores `ready`, because
     `in_progress` states that an agent is on the task. The write is the same locked one and it
     is conditional — a task that is no longer `in_progress` when the failure comes back was
     moved by somebody else and is left alone, which the answer says (`rolledBack`). Two answers
     keep the task where it is: `already-running`, where a session for it is alive, and
     `disabled`, where no worker command is configured and the drop is a person taking the task
     by hand. The transition is deliberately NOT deferred until the session exists: while the
     worktree is prepared it is the only thing excluding a second concurrent `start`.
   - `POST /api/task/:id/rework` (T-0329) — the **Send back for rework** button in the card's
     dialog, and the only route that carries `review` → `in_progress`. The task must ALREADY
     be in `review` (anything else is 409, an unknown id 404), and the endpoint both makes
     that transition and starts the same isolated worker session as `/start`, on the round's
     own branch. That branch must exist: a missing `task/T-NNNN` is refused (`no-branch`),
     because a rework beginning from HEAD would begin without the work it is sent to redo.
     A session already alive on the card also stops the dispatch (`already-running`), and
     **whose session it is decides whether anything was written first** (T-0390). One of this
     board's own is caught before the write: 409, with the card untouched in `review`. One
     belonging to a second board on the same project (T-0102) is not — the check reads this
     board's own session records — so the transition and the round are written, the registry
     file then refuses the dispatch, and both are given back. That answer is a **200** carrying
     `rolledBack: true` and `status: review`, the same pair `/start`'s rollback reports, and
     not a 409. `already-running` is the class in both and could not be anything else, so
     `rolledBack` is the field that tells them apart: `tools/task.mjs rework` maps both to
     exit 9, and the card is in `review` after either. The round the
     dispatch opens is **recorded**, in the `reworked` field above: this endpoint performs
     the transition, so it writes it down, and the number it answers with is that count plus
     one. Until T-0348 it was derived instead — one past the `### Review verdict` sections the
     description held — and that is now only the fallback for a task carrying no record,
     because a description states verdicts and not rounds: a reviewer amending a verdict in
     place opens a second section without the card ever going back to a worker, and counting
     sections calls that a round. Since T-0343 the number is not visible only here: `show`,
     `list --json`, GET `/api/board` and the card itself carry `round` whenever it is greater
     than 1. A card that never went back reports nothing. `resume` does not move the number,
     because it performs no transition out of `review`; `rework` does, because it is one. A
     dispatch that reaches no session puts the task back to `review`, where the transition
     came from, **and puts the recorded count back with it** — a round nothing was dispatched
     for is not a round — by the same conditional write as `/start` (T-0325).
   - `POST /api/task/:id/resume` (T-0333) — the **Resume the work** button on a card in In
     Progress. It is **not** a transition and it writes nothing: the task must ALREADY be in
     `in_progress` (anything else is 409, an unknown id 404), and all the endpoint does is
     start that same isolated worker session on `task/T-NNNN`. It serves the card whose
     session is gone — a board that went down, a crashed worker, a rebooted machine — which
     neither `/start` (it needs `ready`) nor `/rework` (it needs `review`) can reach, and
     which before it could be re-dispatched only by writing a question nobody asked into the
     description. A genuinely running session refuses it, read from the session registry and
     never guessed from the status, which says an agent is on the task either way; a missing
     branch refuses it for `/rework`'s reason. **It has no rollback**, which is a consequence
     and not an omission: with no transition written there is nothing to undo, and a rollback
     would have to invent a status to undo it to. A dispatch that started nothing leaves the
     card `in_progress` with no agent on it — the state it was called in, and the one the
     watchdog already marks (T-0159).
   - `POST /api/task` (T-0074) — the "+" button on the board creates a task. The new task is
     **always** created in status `backlog` (this endpoint can set no other status) and with
     no briefs; the server validates every field (title, type, priority, description, and the
     optional `labels` array by the same rules as `/labels`, an absent or empty one meaning
     none) and is the only side that assigns the ID.
   - `POST /api/task/:id/answer` (T-0085) — the answer form in the card's dialog, for a task
     whose description carries a `### Session questions` section and which is in one of the
     statuses a session can be stopped in: `open`, where the briefing session asks,
     `in_progress`, where the worker session does (T-0101), and `review`, where the review
     session does (T-0122). Anything else is refused with 409:
     there is nothing to answer. It **only appends**, under a `### Answers`
     heading at the end of the description, reusing the same `appendDescriptionSection()` as
     `tools/task.mjs note`: nothing already written is changed or removed by any input, and a
     later answer opens its own section at the end rather than joining an earlier one, so the
     order of questions and answers stays readable (T-0114). A description is the
     shared carrier of refinement decisions, review comments and worker reports, so a browser
     is not given a way to lose them to one bad request; editing what is already there is not
     offered at all. **It changes no status** — answering is not a transition, and it is the
     session that decides whether the task moves on. The optional `restart` flag starts that
     same session again — the briefing one from `open`, the worker one (isolated) from
     `in_progress`, the review one from `review` — with the same non-transactional rule: a
     session that will not start is
     reported in the response, never by undoing the answer. The isolated one takes the same
     branch check `/rework` and `/resume` take, and takes it **after** the write (T-0393): the
     answer a person typed is content and stands, the restart is an action and is refused, so a
     missing `task/T-NNNN` answers 200 with the append done, `answered: true`, and
     `session`/`reason` both `no-branch` beside `branch` and `detail`. It is the one place that
     class arrives in a 200 rather than a 409, because the response has to carry BOTH facts: a
     200 mentioning only the write reads as success, and a 409 mentioning only the refusal
     reads as though nothing was saved. The two dispatches that have no branch of their own —
     the briefing and the review session, which run in the project directory — are not checked
     and cannot be refused for it. Structure-lookalike lines in the answer are **not** rejected — they are escaped on
     write like any description (see "Escaping in the description"), so a markdown heading in
     an answer is ordinary text.

   - `POST /api/task/:id/profile` (T-0108) — the run-profile selector in the card's dialog.
     It writes the `profile` field and nothing else: **no status changes and no session is
     started**. The value must be one the user declared in `BRIEFBOARD_PROFILES` (the empty
     string clears the field back to the default); anything else is refused with 400, so a
     value the board would later refuse to run never reaches the file. A `done`/`cancelled`
     task is refused with 409 — its sessions are behind it. The board offers exactly the
     declared list and shows no control at all when nothing is declared.

   - `POST /api/task/:id/labels` (T-0279) — the label editor in the card's dialog. It replaces
     the whole `labels` list and nothing else: **no status changes and no session is started**.
     The body is `{"labels": ["ui", "docs"]}`; an absent or empty list clears the field, and
     anything failing the name rules above is refused with 400 naming the violation, so a name
     the file could not carry never reaches it. Every status is accepted, which is the
     deliberate difference from `/profile` — a run profile past `review` describes nothing that
     will ever run, while a label is classification and a closed task is exactly what someone
     filters by label in a report. An archived task is still a 404: the endpoint reads and
     writes `doc/backlog.md` alone.

   - `POST /api/task/:id/review` (T-0122) — the "start the review session" button in the card's
     dialog. It is **not** a transition and it writes nothing: the task must ALREADY be in
     `review` (anything else is 409, an unknown id 404), and all the endpoint does is start the
     review session in the project directory — never in a worktree, because the diff it reads
     belongs to the branch the worker created and the verdict goes to the shared backlog. With
     `BRIEFBOARD_REVIEW_CMD` unset the answer is `session: "disabled"` and the board
     offers no button at all — `BRIEFBOARD_ORCHESTRATOR_CMD` is the same setting under the name
     it had until T-0305 and is still read, with `BRIEFBOARD_REVIEW_CMD` winning when both are
     set. The session's own output is the `### Review verdict` section it
     appends through `tools/task.mjs note`; **no status change** comes from either side.

   - `POST /api/task/:id/done` (T-0148) — the **Accept** button in the card's dialog, and the
     only route that sets `done`. The task must ALREADY be in `review` (anything else is 409, an
     unknown id 404) and the endpoint stamps `closed`. Before writing it asks git whether the
     task's branch is merged into the checkout's HEAD, and refuses with 409 and
     `reason: "not-merged"` when exactly one branch matches the task and HEAD does not contain
     it: the board can verify that fact and cannot repair it. A task nobody branched for is
     accepted as it always was, and so is one with SEVERAL matching branches — that ambiguity is
     the board's own, and refusing a human's verdict over it would be worse than recording it.
     The endpoint does **not** merge, and there is still no route that does (T-0117).

     **A check that could not be made is a third answer, not a second yes (T-0389).** When git
     cannot be asked at all it reports no branch and no merge — the same shape a task nobody
     branched for reports — so this used to fall through to accept, and `done` is terminal.
     `no-git` and `not-a-repo` are stable facts about the project: a briefboard project without
     git is legitimate, `done` stays reachable there, and the acceptance is recorded. Anything
     else is the check itself failing, may read differently a second later, and is refused with
     409 under its own class — `timeout` for a git call that never came back, `check-failed` for
     a merge question git answered nothing about (an unborn HEAD does this). Never as
     `not-merged`: a merge check that did not happen must not be reported as one that failed,
     or a caller reading only `reason` goes looking for a branch to merge. Every 200 from this
     route carries `mergeCheck` — `merged`, `no-branch`, `ambiguous-branch`, `no-git` or
     `not-a-repo` — and `merged` is the only value of it that says a branch was verified, so an
     acceptance carrying no merge check is distinguishable from one that carries a verified
     merge. Recording that fact on the card itself is T-0384's, not this field's.
   - `POST /api/task/:id/remove-worktree` (T-0148) — the **Remove the worktree** button, and the
     board's only write to git. It is not a transition and it touches no backlog: it removes
     `.briefboard/worktrees/T-NNNN` and nothing else, under the rules of T-0099 — one branch
     unambiguously belongs to the task, HEAD contains it, and its tree is clean — never with
     `--force`, never while an agent session is running in it, and only for a task in `review` or
     `done` (in `in_progress` that directory is where the work still is). Every refusal is a 409
     naming its `reason` (`not-merged`, `dirty`, `ambiguous-branch`, `session-running`,
     `bad-status`), and a worktree that is already gone a 404. The branch and its commits are
     never touched — deleting a branch stays a terminal act.

   **Every refusal names its class in `reason`, beside the message (T-0323).** The values are
   `no-task` (404), `bad-status` (409, the endpoint's own status gate) and, for `/start` alone,
   `blocked` (409, the dependency gate) — plus the ones particular endpoints add:
   `already-running` (which on `/rework` alone also rides in a 200, beside the write it DID
   undo, T-0390), `no-branch` on the two dispatches past `ready` and on `/answer`'s
   isolated restart (where it rides in a 200 beside the write it did not undo, T-0393), and `not-merged`,
   `dirty`, `ambiguous-branch`, `session-running`, `timeout` and `check-failed` on the two
   above. They are the same names
   `tools/task.mjs` maps to exit codes (`BOARD_EXITS` in `server/boardstatus.js`), never a
   second vocabulary. `/done` and `/remove-worktree` had this from the start; `/start` and
   `/review` sent `{error}` alone until T-0323, so a client told `/start`'s **two different
   409s** apart by matching the server's English — and rewording one sentence in `server.js`
   silently changed that client's exit code. The message stays exactly where it was: `reason`
   is added beside it, so a reader still gets a sentence and no existing client broke.

   Every one of them is narrow by design: the action is part of the route, so there is no
   generic "set any status" endpoint, and the client's own status check is UX only — the
   server re-checks it and is the source of truth. All of them use the same `server/parser.js`
   as `tools/task.mjs` — the same `parseBacklog`/`serializeBacklog`, the same shared
   `addTask()` for creation, the same `appendDescriptionSection()` for appending, and the same
   locked atomic-write pattern (tmp file + rename) — so the CLI and the UI can never produce
   different formats or duplicate IDs. This does not override the rule in point 2: apart from
   the transitions listed here, every status change is still made only by the
   orchestrator (and the worker's two transitions) through the CLI — only explicit approval in `/brief-draft`
   sets `ready` in the UI. No route sets `review` (`/briefing`, `/review` and `/resume` start a session and change
   nothing), `in_progress` has two, the step out of `ready` and the step back out of `review`,
   and `done` only the one above,
   out of `review` and behind the merge check. `backlog` has one too, and it is the one step of
   the graph that runs in both directions (T-0141).
   What that check reads is a sixteenth route, `GET /api/git/:id`: the
   task's branch, whether HEAD contains it, its worktree and whether that tree is clean. It is
   a read, it is asked for when a card is opened or rechecked rather than on every board
   update, and it changes nothing at all.
