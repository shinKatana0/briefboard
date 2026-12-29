#!/usr/bin/env node
/**
 * task.mjs — CLI for agents. Guarantees PROTOCOL.md format and atomic writes.
 *
 * Every subcommand refuses what it has no place for — an extra positional
 * argument, an unknown flag, an unknown command — instead of ignoring it (see
 * SPECS below, T-0220). The shapes are declared there, not in the case blocks.
 *
 *   node tools/task.mjs add --type feature|bug|external --priority Blocker|Critical|Major|Medium|Minor --title "..." [--desc "..."] [--labels ui,docs]
 *       # `external` = something a third party owes us (access, keys, an answer);
 *       # other tasks wait on it through `depends` (see agents/PROTOCOL.md).
 *       # --desc - reads the description from stdin (as note --text - does), and
 *       # refuses an empty one rather than filing a task with a dash (T-0198).
 *       # --labels takes the same ONE comma-separated argument the `labels`
 *       # subcommand does, and follows the same rules: it is there so a project
 *       # whose every task must carry a label can file one in a single command
 *       # (T-0282), instead of a second call that gets dropped.
 *   node tools/task.mjs status T-0007 <backlog|open|ready|in_progress|review|done|cancelled> [--force]
 *       # transition must follow the lifecycle graph (server/parser.js TRANSITIONS);
 *       # ready -> in_progress additionally requires every task in `depends` to be
 *       # done/cancelled; --force allows any transition between valid statuses and
 *       # overrides that dependency gate (prints a WARNING for both), but never
 *       # bypasses the "ready requires a brief" invariant.
 *   node tools/task.mjs priority T-0007 <Blocker|Critical|Major|Medium|Minor>
 *       # no lifecycle graph and no --force: any priority may follow any other,
 *       # so there is nothing to check beyond membership of the same list
 *       # `add --priority` uses. A change appends one line under
 *       # "### Priority changes" in the description - a card that silently
 *       # becomes Critical reads later as though it always was (T-0302).
 *   node tools/task.mjs depends T-0007 T-0001,T-0002  # set the prerequisite list (replaces it)
 *   node tools/task.mjs depends T-0007 --clear        # drop the prerequisite list
 *   node tools/task.mjs labels T-0007 ui,docs         # set the whole label list (replaces it)
 *   node tools/task.mjs labels T-0007 --clear         # drop the labels
 *       # the set of labels is the user's and implicit: a label exists while
 *       # some task carries it, so there is nothing to declare and nothing to
 *       # register. Names are compared as written (`ui` and `UI` are two), and
 *       # the rules they follow are in agents/PROTOCOL.md.
 *   node tools/task.mjs profile T-0007 fast          # run profile for this task's sessions
 *   node tools/task.mjs profile T-0007 --clear       # back to the default profile
 *       # the legal values are declared by the user in BRIEFBOARD_PROFILES
 *       # (comma-separated, first one is the default); briefboard never
 *       # interprets them, it only checks membership and substitutes {profile}
 *       # into the session command template.
 *   node tools/task.mjs brief T-0007 <slug>          # creates doc/brief/T-0007-NN-slug.md and links it
 *       # NN is one past the highest the TASK already links, so a brief file the
 *       # task does not link is invisible to it. A file already holding the
 *       # computed brief id is never overwritten: the command refuses and writes
 *       # nothing at all (T-0264).
 *   node tools/task.mjs link T-0007-01               # links a brief file that already exists
 *       # the other half of the same accident: `brief` refuses to write over a
 *       # file written by hand, and this is how that file gets onto the task's
 *       # `briefs:` line without anyone editing doc/backlog.md (T-0267).
 *   node tools/task.mjs note T-0007 --section "Worker report" --text "..."
 *   node tools/task.mjs note T-0007 --section "Worker report" --text -   # text from stdin
 *       # appends to the task description under "### <section>"; never rewrites
 *       # what is already there. This is how a worker isolated in a worktree
 *       # writes its report into the SHARED backlog (AGENTBOARD_ROOT, T-0079).
 *   node tools/task.mjs show T-0007 [--full]
 *       # the task as JSON. Worker reports are left out by default (T-0161) and
 *       # the JSON says so in its `omitted` field; --full prints the description
 *       # exactly as it is stored.
 *   node tools/task.mjs list [--status ready] [--label ui,docs] [--all] [--json]
 *       # the live backlog only; --all adds the archived (closed) tasks.
 *       # --label is the one flag that may be REPEATED: each occurrence is one
 *       # comma-separated set the task must carry ANY name of, and every
 *       # occurrence must match - so `--label a,b --label c` is (a OR b) AND c.
 *       # The board's own Labels filter is OR; the two are described side by
 *       # side in doc/guide/guide.en.md (T-0303). One occurrence holds at most
 *       # MAX_LABELS names - what a task itself may carry - and a longer set is
 *       # REFUSED rather than truncated (T-0309).
 *       # --json prints ONE document {tasks, count} on stdout and nothing else,
 *       # using the field names `show` and GET /api/board already use.
 *   node tools/task.mjs runnable [--label ui,docs] [--status ready] [--json]
 *       # the tasks that can be STARTED now: status `ready` and no unsatisfied
 *       # prerequisite, decided by the same blockingDependencies() the board's
 *       # blocked marker and the ready -> in_progress guard use - never a second
 *       # definition of "startable" (T-0304). --status can only narrow that set,
 *       # so `runnable --status review` is empty rather than an error, and --json
 *       # prints `list --json`'s own {tasks, count} document. --all is REFUSED:
 *       # the archive holds closed tasks only and none of them can be `ready`,
 *       # so the flag has no way to change this answer (T-0310).
 *   node tools/task.mjs summary [--label ui,docs] [--json]
 *       # how much of a scope is left, in one document: a count per status (all
 *       # of STATUSES, so they sum to `total`), `blocked` as a cross-cutting
 *       # count over the same dependency rule, the `runnable` ids, and
 *       # `complete`. Counts BOTH files always (T-0310): a FINISHED scope is
 *       # exactly the one `archive` has emptied out of doc/backlog.md, so
 *       # reading the live file alone made it print what a label nobody ever
 *       # used prints. --status and --all are both REFUSED: a summary IS the
 *       # count per status, and the archive is already in scope.
 *       # `complete` is total > 0 AND every task done/cancelled - an EMPTY scope
 *       # is deliberately not complete, so a typo'd label does not read as a
 *       # finished phase. It is a statement about briefboard's own tasks and
 *       # never acceptance of anything outside them. `scope` echoes the query
 *       # as it was asked: `labels` is one array per --label occurrence (names
 *       # inside a set are alternatives, the sets are ANDed) and `labelQuery`
 *       # is that same query rendered for a human.
 *   node tools/task.mjs start T-0007 [--json]
 *       # takes a `ready` task into `in_progress` and starts the worker session,
 *       # by POSTing the board's own /api/task/T-0007/start - the action the drag
 *       # into In Progress performs. It is a CLIENT and checks nothing itself:
 *       # the status gate, the dependency gate and the worktree are the server's
 *       # (T-0319). A board must therefore be RUNNING, because a session does not
 *       # outlive the board process; with none, this refuses and writes nothing.
 *   node tools/task.mjs rework T-0007 [--json]
 *       # the same client against /api/task/T-0007/rework: takes a `review` task
 *       # back into `in_progress` and starts a worker session on the branch the
 *       # previous round is already on. `review -> in_progress` was always legal
 *       # and never needed --force; what this adds is the DISPATCH, which `status
 *       # T-0007 in_progress` does not make (T-0329). It refuses when task/T-0007
 *       # is gone - a rework would then start from HEAD and lose that round - and
 *       # --json carries the round it is beginning, derived from the verdicts
 *       # already written and stored nowhere.
 *   node tools/task.mjs resume T-0007 [--json]
 *       # the same client against /api/task/T-0007/resume: puts a worker back on a
 *       # task that is ALREADY `in_progress` and whose session is gone - a board
 *       # that was interrupted, a worker that crashed, a machine that rebooted.
 *       # It writes NO status: the card is already where it belongs, so nothing
 *       # moves and nothing is rolled back (T-0333). It refuses while a session is
 *       # genuinely running - read from the board's registry, which is the only
 *       # thing that can tell a dead session from a live one - and when task/T-0007
 *       # is gone, for the same reason `rework` does.
 *   node tools/task.mjs review-start T-0007 [--json]
 *       # the same client against /api/task/T-0007/review: the review session the
 *       # card's button starts. Requires status `review` and changes NO status -
 *       # the session reads the branch's diff, runs the tests and appends a
 *       # verdict section; it never sets `done` and there is no merge route at
 *       # all (T-0117, T-0320).
 *       # Both refuse before posting when the board runs no such session, and
 *       # both map every outcome through ONE table to an exit code and, under
 *       # --json, to the `reason` of the document they print (see the guide).
 *   node tools/task.mjs acceptance-review T-0007 [--brief T-0007-01] [--json]
 *       # AI-assisted acceptance review (T-0350): the task's acceptance criteria
 *       # read against the "### Worker report" on its card, ONE ROW PER
 *       # CRITERION so that silence is impossible, every row claiming coverage
 *       # carrying a quote, and a quote that does not occur in the report being
 *       # REFUSED rather than printed as evidence.
 *       # It answers "does any text address this", never "is this satisfied".
 *       # The whole result is marked AI-INFERRED / UNVERIFIED and is STORED
 *       # NOWHERE: it is printed, and no flag writes it into the card. One audit
 *       # line per call goes to .briefboard/model-calls.jsonl and carries none of
 *       # the answer. Needs BRIEFBOARD_MODEL_URL and BRIEFBOARD_MODEL_NAME; with
 *       # neither set it refuses (exit 5) and calls nothing.
 *   node tools/task.mjs archive [--dry-run]
 *       # moves every done/cancelled task to doc/backlog-archive.md, same format.
 *       # The archive is read-only afterwards; the board keeps showing those
 *       # tasks, and `show` still finds them (T-0156). A board that was started
 *       # before the archive existed does not, so the command says so (T-0174).
 *   node tools/task.mjs board                        # is a board running for this project, and where
 *       # reads .briefboard/boards/<pid>.json of AGENTBOARD_ROOT the same way the
 *       # archive warning does: a trace counts only when its pid is alive. Prints
 *       # the pid, the bound address and port, the version and the start time.
 *   node tools/task.mjs sessions                     # agent sessions the board has running (or has run)
 *       # reads .briefboard/sessions/registry.json of AGENTBOARD_ROOT; needs no
 *       # board of its own. Check it before sending a worker at a task: two
 *       # agents on one task/T-NNNN branch is the accident it exists to stop.
 *   node tools/task.mjs release-session T-0007 [--confirm] [--json]
 *       # A PERSON releases a session record that pins a task and that no code is
 *       # entitled to end by itself: its board pid is alive in somebody else's
 *       # hands and its identity token cannot say whose (T-0406). Without
 *       # --confirm it only shows what it would release — the board pid, the
 *       # token's answer and why, and the log — and exits 4 having written
 *       # nothing. It REFUSES a record whose token agrees, because that board is
 *       # alive and the session with it. Nothing is deleted: the record ends as
 *       # `interrupted`, so `sessions` still shows the run that happened.
 *   node tools/task.mjs validate                     # structural check of doc/backlog.md (see server/validate.js)
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  parseBacklog,
  nowStamp,
  STATUSES,
  PRIORITIES,
  TRANSITIONS,
  TASK_ID_RE,
  BRIEF_ID_RE,
  blockingDependencies,
  checkLabels,
  normalizeLabels,
  MAX_LABELS,
  dependencyCycles,
  appendDescriptionSection,
  stripWorkerReports,
  reworkRound,
  recordReviewExit,
  updateBacklog,
  addTask,
  localStamp,
  archiveClosedTasks,
  CLOSED_STATUSES,
  readArchivedTasks,
  archivePathFor,
  findBriefFile,
  resolveLockTimeout,
  REVIEW_VERDICTS,
  EVIDENCE_TYPES,
  EVIDENCE_CLASSES,
  criterionHash,
  buildReviewRow,
  appendReviewRow,
  lastReviewRecordNumber,
  parseReviewRecords,
  reviewCoverage,
} = require('../server/parser.js');

// The human decision record (T-0488). Required at the top rather than inside the
// case block, because SPECS below builds its usage line out of these two lists —
// a fourth decision type or a third subject kind then documents itself in the
// message a person sees, instead of in a string beside the code that has one.
const {
  DECISION_TYPES,
  SUBJECT_KINDS,
  parseSubject,
  buildDecisionRecord,
  appendDecision,
  readDecisions,
} = require('../server/decisions.js');

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// AGENTBOARD_ROOT points to the project whose doc/ we edit (defaults to the installation itself)
const ROOT = process.env.AGENTBOARD_ROOT ? path.resolve(process.env.AGENTBOARD_ROOT) : TOOL_ROOT;
const BACKLOG = path.join(ROOT, 'doc', 'backlog.md');
const ARCHIVE = archivePathFor(BACKLOG);
const BRIEF_DIR = path.join(ROOT, 'doc', 'brief');
// Path as the reader would type it, for messages: the absolute one is noise in
// a line whose point is "there is a second file".
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

// The one sanitiser for text that comes out of a file and reaches a terminal.
// It was written here, in a CLI entry point nothing can require, so the four
// other prints of such text could not reach it. It lives in server/trace.js now
// - the module that reads both files, and the one that already holds
// judgeHost(), the other guard on the same data (T-0436).
const { termSafe } = require('../server/trace.js');

// Local date+time stamp "YYYY-MM-DD HH:MM:SS" - shared implementation lives in
// server/parser.js (nowStamp), used identically by the CLI and by server.js.
const today = nowStamp;
const die = (msg) => { console.error('ERROR: ' + msg); process.exit(1); };

// Abort a locked mutation without writing. We must NOT call die()/process.exit()
// inside updateBacklog(): process.exit skips finally blocks, so the lock file
// would leak. Throw instead (finally runs on throw, releasing the lock), then
// convert to die() outside the lock. See doc/brief/T-0046-01-backlog-write-lock.md.
class CliError extends Error {}
const fail = (msg) => { throw new CliError(msg); };

// Same abort, for a refusal about how the command was CALLED rather than about
// the state of the repository - it comes out of the lock as dieUsage() instead
// of die(), so it carries the subcommand's usage line like every other
// call-shaped refusal since T-0220 (T-0284).
class CliUsageError extends CliError {}
const failUsage = (msg) => { throw new CliUsageError(msg); };

// Read-only load (list/show); mutating commands read inside updateBacklog's lock.
function readTasks() {
  if (!fs.existsSync(BACKLOG)) return [];
  return parseBacklog(fs.readFileSync(BACKLOG, 'utf8'));
}

// Live tasks plus archived ones. A `depends` entry may point across that border
// - the prerequisite was done and then archived - and resolving it against the
// backlog alone would report it as "not found", i.e. as forever unsatisfied.
// Only the dependency rules need this; everything the CLI writes stays live.
function withArchived(tasks) {
  return tasks.concat(readArchivedTasks(BACKLOG));
}

// One task as `list --json` prints it (T-0303). The field NAMES are the ones
// `show` and GET /api/board already use - id/title/type/status/priority/labels/
// depends/briefs/created/closed, plus `blockedBy` from blockingDependencies(),
// which is the board API's own name for exactly this. Renaming any of them here
// would give the product a third task shape to keep in step.
//
// The description is left out on purpose: this is a listing, and descriptions
// are most of the backlog's bulk (63% of this one). The stability this promises
// is written in the guide: a field that exists keeps its name, its type and its
// meaning, new fields may appear in any release, and a consumer ignores what it
// does not recognise.
// ---------- what a task took (T-0344) ----------
// `startedAt` and `endedAt` were both being recorded and the difference between
// them was computed nowhere the CLI could see: `sessions` printed the start and
// the log path, and `show` said nothing at all. This is that difference.
//
// Whole seconds, and the largest two units only: the figure answers "was this
// card expensive", and a third unit adds precision nobody is asking a wall clock
// for. Deliberately NOT locale-aware — the CLI speaks English everywhere, and
// the board's own block is where this reads in the user's language.
function formatSpent(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  if (!Number.isFinite(total)) return '0s';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

// One session's own span. A run still going is measured up to now, which is what
// makes it worth marking as unfinished wherever it is printed.
function sessionDuration(session) {
  const started = Date.parse(session.startedAt);
  const ended = session.endedAt ? Date.parse(session.endedAt) : Date.now();
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return formatSpent(0);
  return formatSpent(Math.max(0, ended - started));
}

// Every task's cost as the board would report it, read straight from the session
// registry — or an empty map when no session ever ran here, which is an answer
// and not a failure. The registry is read ONCE per command: `list` would
// otherwise open it per task.
function readCosts() {
  try {
    const { readSessionRegistry } = require('../server/sessions.js');
    return readSessionRegistry(ROOT).costs || {};
  } catch {
    // A registry this CLI cannot read costs the caller a field, never the
    // command: `show` exists to print the task.
    return {};
  }
}

// What a task cost, for the documents `show` and `list --json` print. Absent
// when no session ever ran on it — a zero would claim the task was free, and
// "nobody has run an agent on this" is a different statement.
//
// TOTALLED over every session, never the last one (T-0344): a card on its third
// round whose figure covers only the third round is the more misleading of the
// two answers, and it is misleading in the direction that hides the expensive
// cards. `sessions` is where a single run's figure is listed, one per line.
//
// `spent` is the human's copy of `spentMs` and nothing is derived from it. There
// is no threshold and no warning: a duration measures a machine and a task at
// once, and no constant bounds both.
function costEntry(cost) {
  if (!cost || !cost.sessions) return null;
  const out = {
    sessions: cost.sessions,
    spentMs: cost.durationMs,
    spent: formatSpent(cost.durationMs),
  };
  // Both of these say which part of the number is missing rather than letting an
  // understated figure pass for an exact one: `running` means it is still growing,
  // `dropped` means the registry has already evicted that many of the task's runs.
  if (cost.running) out.running = true;
  if (cost.dropped) out.dropped = cost.dropped;
  return out;
}

function listEntry(task, known, costs) {
  const entry = {
    id: task.id,
    title: task.title,
    type: task.type,
    status: task.status,
    priority: task.priority,
    labels: task.labels,
    depends: task.depends,
    briefs: task.briefs,
    created: task.created,
    closed: task.closed,
    blockedBy: blockingDependencies(task, known),
  };
  // Present only above 1, the same rule `show` and GET /api/board follow
  // (T-0343): absent means the task was never sent back, which is most of them.
  const round = reworkRound(task);
  if (round > 1) entry.round = round;
  const cost = costEntry(costs && costs[task.id]);
  if (cost) entry.cost = cost;
  return entry;
}

// Abort a mutation aimed at a task that is not in the live backlog. An archived
// id gets its own message: `show` finds that task, so "not found" would be a
// lie, and the reader would go looking for a file the task is no longer in.
// Every writing command refuses an archived task, `note` included - the archive
// is read-only, and appending to a closed task there would mean writing a second
// file that nothing else ever writes (T-0156).
function failMissing(id) {
  const archived = readArchivedTasks(BACKLOG).some((t) => t.id === id);
  fail(
    archived
      ? `${id} is archived (${rel(ARCHIVE)}) and cannot be changed: done and cancelled are terminal. ` +
          `To read it: node tools/task.mjs show ${id}`
      : `task ${id} not found`
  );
}

// Abort `brief` rather than write the template over a file that already answers
// to this brief id. Two finished briefs were destroyed that way, and the call
// that did it printed the path exactly as a successful one does (T-0264).
function failBriefTaken(briefId, file) {
  const taskId = briefId.slice(0, briefId.lastIndexOf('-'));
  fail(
    `${briefId} already has a file: ${rel(file)}\n` +
      '  Nothing was written - the template would have replaced its content.\n' +
      "  NN is one past the highest the task already links, so a file it does not link is invisible to it.\n" +
      `  If that file is this brief, link it: node tools/task.mjs link ${briefId}\n` +
      `  (that is the whole fix - ${taskId} then knows the file, and the next brief gets the next number);\n` +
      '  if it is stale, move it aside and run the command again.'
  );
}

// The next free brief number for a task: one past the highest NN it already
// links, NOT briefs.length + 1. `link` (T-0267) can attach a file whose number
// is not the next one - T-0007-03 to a task linking nothing - and counting the
// list would then hand out 02, and on the call after that 03 again: a number the
// task already holds. That collision is refused by failBriefTaken() above, on a
// message telling the reader to link a file that is already linked, i.e. a dead
// end with no way out through the CLI (measured before this changed). A hole in
// the numbering is harmless - the order of `briefs:` means nothing and NN is a
// label, not an index - and repeating a number is not.
//
// Only this task's own ids count: `briefs:` is hand-editable and may carry an id
// belonging to another task.
function nextBriefNumber(task) {
  let highest = 0;
  for (const briefId of task.briefs) {
    if (!briefId.startsWith(task.id + '-')) continue;
    highest = Math.max(highest, Number(briefId.slice(task.id.length + 1)));
  }
  return highest + 1;
}

// What the CLI may honestly say about a board that is open while we archive, and
// the sentence every place that prints one uses. Both live in
// server/boardstatus.js since T-0326, because `briefboard status` prints the same
// reading and a second implementation of one liveness check drifts apart silently
// (T-0171, runGit).
const boardStatus = () => require('../server/boardstatus.js');
const openBoards = () => boardStatus().openBoards(ROOT);
const describeBoard = (board) => boardStatus().describeBoard(board);

function warnOpenBoard() {
  const { traced, untraced, dir, registry, since } = openBoards();
  for (const board of traced) {
    console.error(`WARNING: ${describeBoard(board)}`);
    console.error(`  (${rel(board.file)}).`);
  }
  for (const pid of untraced) {
    console.error(`WARNING: a board is running for this project: pid ${pid}`);
    console.error(`  (${rel(registry)} has a session it started still running;`);
    console.error(`  it left no ${rel(dir)} entry, so it predates briefboard ${since}).`);
  }
  if (!traced.length && !untraced.length) {
    console.error(`NOTE: no board is running for this project: no live entry in ${rel(dir)}, and no`);
    console.error(`  session running either. Only a board older than briefboard ${since} could be open`);
    console.error('  unseen — those left no entry.');
  }
  console.error(`  An open board that predates ${rel(ARCHIVE)} reads ${rel(BACKLOG)} alone, and the closed`);
  console.error('  tasks are not in it any more: its Done and Cancelled columns look emptied until it is');
  console.error('  restarted. A board that knows the archive follows both files and needs nothing.');
}

// "-" as a flag's value means the value is on standard input - the form anything
// multi-line is passed in, because a shell argument is where such a text gets
// mangled. Empty input under an explicit "-" is a caller who piped nothing, and
// accepting it is silent data loss: T-0193 was filed exactly that way, with a
// dash where the finding it existed to carry should have been, and the finding
// had to be restored by hand from a worker's report (T-0198).
//
// `name` is the subcommand, and it is required rather than defaulted: this is
// shared by `add` and `note`, and a refusal here is about how the command was
// called, so it owes the caller that command's usage line (T-0284). An optional
// parameter is how the third call site would silently get the usage-less form
// back.
function readStdinValue(name, flag) {
  let text = '';
  try {
    text = fs.readFileSync(0, 'utf8');
  } catch {
    dieUsage(name, `${flag} - expects the text on standard input (pipe it in)`);
  }
  if (!text.trim())
    dieUsage(name, `${flag} - got nothing on standard input: pipe the text in, or pass it as ${flag} "..."`);
  return text;
}

// Every subcommand's shape, declared in one table (T-0220). Until this existed
// each case block destructured `rest` and took the first tokens it wanted, so
// anything past them fell on the floor without a word or a non-zero exit:
// `depends T-0218 T-0208 T-0214 T-0215 T-0216` recorded ONE prerequisite, and the
// board then showed a task as unblocked while three of them were still open. The
// same mistake was made twice in one hour by someone who already knew about the
// first one — a call that is wrong has to be unable to look like a call that is
// right, and only a declared shape can tell them apart.
//
//   args  - the positional arguments, named as they appear in the usage line.
//           Anything beyond them is a refusal.
//   flags - 'value' consumes the next token, 'bool' consumes nothing, 'values'
//           consumes the next token like 'value' but KEEPS every occurrence
//           instead of letting the last one win (T-0303). An unknown
//           flag is a refusal as well: `archive --dryrun` is not a dry run, it is
//           an archive run, and nothing in the output used to say so. The sibling
//           CLI (bin/briefboard-init.mjs) has refused unknown options all along.
//   usage - printed under every refusal, so the message that stops a wrong call
//           also carries the right one.
//   hint  - an extra line for the specific wrong call the refusal exists for.
const SPECS = {
  add: {
    args: [],
    flags: { type: 'value', priority: 'value', title: 'value', desc: 'value', labels: 'value' },
    usage:
      'node tools/task.mjs add --type feature|bug|external --priority Blocker|Critical|Major|Medium|Minor --title "..." [--desc "..."] [--labels ui,docs]',
    hint: (positional) => `the title is a flag, not a position: --title ${quote(positional[0])}`,
  },
  status: {
    args: ['T-0007', `<${STATUSES.join('|')}>`],
    flags: { force: 'bool' },
    usage: `node tools/task.mjs status T-0007 <${STATUSES.join('|')}> [--force]`,
  },
  // Its neighbour above in every way that matters - one task id, one value out
  // of a closed list - minus the graph: any priority may follow any other, so
  // there is no transition to bypass and deliberately no --force (T-0302).
  priority: {
    args: ['T-0007', `<${PRIORITIES.join('|')}>`],
    flags: {},
    usage: `node tools/task.mjs priority T-0007 <${PRIORITIES.join('|')}>`,
  },
  depends: {
    args: ['T-0007', 'T-0001,T-0002'],
    flags: { clear: 'bool' },
    usage: 'node tools/task.mjs depends T-0007 T-0001,T-0002 | --clear',
    // The exact call that produced this task, answered with the one that was
    // meant: separating ids by spaces is how a person types a list, and the tool
    // used to take the first and drop the rest.
    hint: (positional) =>
      positional.length > 1 && positional.slice(1).every((a) => TASK_ID_RE.test(a))
        ? 'the whole prerequisite list is ONE comma-separated argument:\n' +
          `  node tools/task.mjs depends ${positional[0]} ${positional.slice(1).join(',')}`
        : '',
  },
  labels: {
    args: ['T-0007', 'ui,docs'],
    flags: { clear: 'bool' },
    usage: 'node tools/task.mjs labels T-0007 ui,docs | --clear',
    // Same shape and same accident as `depends` above: a list typed the way a
    // person types one - separated by spaces - would record the first name and
    // drop the rest.
    hint: (positional) =>
      positional.length > 1
        ? 'the whole label list is ONE comma-separated argument:\n' +
          `  node tools/task.mjs labels ${positional[0]} ${positional.slice(1).join(',')}`
        : '',
  },
  profile: {
    args: ['T-0007', '<profile>'],
    flags: { clear: 'bool' },
    usage: 'node tools/task.mjs profile T-0007 <profile> | --clear',
  },
  brief: {
    args: ['T-0007', '<slug>'],
    flags: {},
    usage: 'node tools/task.mjs brief T-0007 <slug>',
    hint: (positional) =>
      `the slug is one argument: node tools/task.mjs brief ${positional[0]} ${positional
        .slice(1)
        .join('-')
        .toLowerCase()}`,
  },
  // A verb of its own rather than `brief --link` (T-0267). The two commands have
  // opposite preconditions - `brief` refuses when the file exists, `link`
  // requires it to - and a flag that inverts the precondition of the command it
  // is attached to reads as "create" while creating nothing. It also has to be
  // nameable in the refusal `brief` prints: pointing that reader back at `brief`
  // is what the message is trying to lead them out of. The cost is a thirteenth
  // subcommand in a set T-0220 keeps narrow, paid once.
  link: {
    args: ['T-0007-01'],
    flags: {},
    usage: 'node tools/task.mjs link T-0007-01',
    // `link T-0007 T-0007-01` is the call to expect: every other command that
    // touches a task takes the task id first, and here it is already inside the
    // brief id.
    hint: (positional) => {
      const briefId = positional.find((a) => BRIEF_ID_RE.test(a));
      return briefId
        ? `the brief id names its own task: node tools/task.mjs link ${briefId}`
        : '';
    },
  },
  note: {
    args: ['T-0007'],
    flags: { section: 'value', text: 'value' },
    usage:
      'node tools/task.mjs note T-0007 --section "Worker report" --text "..."   (--text - reads stdin)',
    hint: () =>
      'a multi-line report is not a positional argument: pass it as --text "..." , or pipe it in with --text -',
  },
  show: {
    args: ['T-0007'],
    flags: { full: 'bool' },
    usage: 'node tools/task.mjs show T-0007 [--full]',
    hint: () => 'one task per call: show prints the task whose id is given, and there is no second slot',
  },
  list: {
    args: [],
    flags: { status: 'value', label: 'values', all: 'bool', json: 'bool' },
    usage: 'node tools/task.mjs list [--status ready] [--label ui,docs] [--all] [--json]',
    hint: (positional) => `the status is a flag, not a position: --status ${positional[0]}`,
  },
  // `list`'s flags MINUS --all, because it IS `list` narrowed by the lifecycle
  // (T-0304). --status stays because it can only narrow a set the lifecycle has
  // already defined, which is harmless and occasionally useful. --all could do
  // neither: the archive holds closed tasks only and `runnable` requires
  // `ready`, so the flag would have advertised an effect it has no way to have
  // (T-0310). It is refused exactly as summary's --status is - by being declared
  // nowhere, which sends parseArgs down its unknown-flag path.
  runnable: {
    args: [],
    flags: { status: 'value', label: 'values', json: 'bool' },
    usage: 'node tools/task.mjs runnable [--label ui,docs] [--status ready] [--json]',
    hint: (positional) => `the label is a flag, not a position: --label ${positional[0]}`,
  },
  // The same set of flags MINUS --status and --all, and each absence is a
  // decision. --status: a summary IS the count per status, so narrowing by one
  // would leave every other number in the document wrong. --all: `summary` reads
  // both files whatever it is given (T-0310), so the flag can no longer change
  // the answer - and on a command built for a machine to act on, a flag that
  // cannot change an answer is a flag claiming that it can. Declaring them
  // nowhere is what refuses them - the unknown-flag path of parseArgs prints the
  // usage line, as it does for every flag a command has no place for (T-0220).
  summary: {
    args: [],
    flags: { label: 'values', json: 'bool' },
    usage: 'node tools/task.mjs summary [--label ui,docs] [--json]',
    hint: (positional) => `the label is a flag, not a position: --label ${positional[0]}`,
  },
  insights: {
    args: ['<enable|disable|status|prune>'],
    flags: { project: 'value' },
    usage: 'node tools/task.mjs insights <enable|disable|status|prune> [--project <existing-project-id>]',
  },
  // The two commands that act through a running board (T-0319, T-0320). One task
  // and one optional flag each: there is deliberately no --force here, because the
  // override of the dependency gate stays where it warns loudly - `status T-0007
  // in_progress --force` - and a board must never begin blocked work.
  start: { args: ['T-0007'], flags: { json: 'bool' }, usage: 'node tools/task.mjs start T-0007 [--json]' },
  // `review-start` and not plain `review`: the latter would sit beside `status
  // T-0007 review` meaning the opposite thing - one asks for a session, the other
  // moves the card (T-0320).
  'review-start': {
    args: ['T-0007'],
    flags: { json: 'bool' },
    usage: 'node tools/task.mjs review-start T-0007 [--json]',
  },
  // The third client (T-0329), and no --force here either: the transition it asks
  // for has never needed one.
  rework: { args: ['T-0007'], flags: { json: 'bool' }, usage: 'node tools/task.mjs rework T-0007 [--json]' },
  // The fourth (T-0333). `resume` and not `restart`, which the card's answer form
  // already uses for restarting the session that asked a question, and not
  // `rework`, which says something was reviewed. What is resumed is the WORK: it
  // was begun, its session is gone, and the card never moved.
  resume: { args: ['T-0007'], flags: { json: 'bool' }, usage: 'node tools/task.mjs resume T-0007 [--json]' },
  // The one command that asks a model anything (T-0350). --brief and not a
  // second positional: a card may link several briefs and the flag has to be
  // absent-able, which a positional in slot two cannot be while the id is in
  // slot one. No --force and nothing that writes: this command has no write to
  // override, by design.
  'acceptance-review': {
    args: ['T-0007'],
    flags: { brief: 'value', json: 'bool' },
    usage: 'node tools/task.mjs acceptance-review T-0007 [--brief T-0007-01] [--json]',
    hint: (positional) =>
      positional.length > 1 && BRIEF_ID_RE.test(positional[1])
        ? `the brief is a flag, not a position: --brief ${positional[1]}`
        : '',
  },
  // The per-criterion review record (T-0384). One subcommand and not two,
  // because it is one object: `review-record T-0007` reads it, and the write
  // flags write one row of it. The write is the ONLY writer there is — nothing
  // in the server routes to it and no model reaches it (asserted structurally in
  // tests/review-record.test.js), which is the point of putting it here.
  //
  // --evidence is repeatable rather than comma-separated: a reference is a path,
  // a branch name or a session id, and any of those may carry a comma.
  'review-record': {
    args: ['T-0007'],
    flags: {
      brief: 'value',
      criterion: 'value',
      verdict: 'value',
      reasoning: 'value',
      evidence: 'values',
      new: 'bool',
      json: 'bool',
    },
    usage:
      'node tools/task.mjs review-record T-0007 [--brief T-0007-01] [--json]\n' +
      `       node tools/task.mjs review-record T-0007 --criterion 3 --verdict <${REVIEW_VERDICTS.join('|')}>` +
      ' --reasoning "..." [--evidence <type>:<ref>] [--brief T-0007-01] [--new]\n' +
      `       evidence types: ${EVIDENCE_TYPES.map((t) => `${t} (${EVIDENCE_CLASSES[t]})`).join(', ')}` +
      ' — the class comes with the type and is never given',
    hint: (positional) =>
      positional.length > 1 && /^\d+$/.test(positional[1])
        ? `the criterion is a flag, not a position: --criterion ${positional[1]}`
        : '',
  },
  // The durable human decision (T-0488). One command and not two, for
  // review-record's reason: it is one object, read with no write flags and
  // written with them. It takes NO positional, because the thing it is about is
  // not always a task — a decision names its subject by kind and id, and `item`
  // is a kind whose ids are the producer's, not this board's.
  //
  // --actor has no default, no fallback and no environment variable behind it.
  // That absence is the card: an inferred actor is a decision attributed to a
  // person who did not make it, which is worse than an unattributed one.
  'decision-record': {
    args: [],
    flags: { subject: 'value', actor: 'value', type: 'value', reason: 'value', context: 'value', json: 'bool' },
    usage:
      `node tools/task.mjs decision-record [--subject <${SUBJECT_KINDS.join('|')}>:<id>] [--json]\n` +
      `       node tools/task.mjs decision-record --subject <${SUBJECT_KINDS.join('|')}>:<id> --actor "..."` +
      ` --type <${DECISION_TYPES.join('|')}> [--reason "..."] [--context "..."]\n` +
      '       the actor is given and never inferred: there is no default and nothing to fall back to',
    hint: (positional) =>
      TASK_ID_RE.test(positional[0] || '')
        ? `the subject is a flag and carries its kind: --subject task:${positional[0]}`
        : '',
  },
  archive: { args: [], flags: { 'dry-run': 'bool' }, usage: 'node tools/task.mjs archive [--dry-run]' },
  board: { args: [], flags: {}, usage: 'node tools/task.mjs board' },
  sessions: { args: [], flags: {}, usage: 'node tools/task.mjs sessions' },
  // Its own command and not a flag on anything (T-0406). `stop` asks a board to
  // stop a session it owns, and the whole situation here is that there is no
  // such board to ask: reusing that word would make it mean two different things
  // depending on whether anything is running.
  //
  // `--confirm` and not a plain do-it: without it the command shows what it
  // would release and writes nothing, so the facts a person is being asked to
  // judge — the board pid, what the token said and why, the log — are in front
  // of them BEFORE they decide, not printed afterwards as a receipt.
  'release-session': {
    args: ['T-0007'],
    flags: { confirm: 'bool', json: 'bool' },
    usage: 'node tools/task.mjs release-session T-0007 [--confirm] [--json]',
  },
  validate: { args: [], flags: {}, usage: 'node tools/task.mjs validate' },
};

const quote = (s) => JSON.stringify(s);

function dieUsage(name, message, hint) {
  console.error('ERROR: ' + message);
  if (hint) console.error('  ' + hint);
  console.error('usage: ' + SPECS[name].usage);
  process.exit(1);
}

// Split a subcommand's argv into positionals and flags, refusing anything the
// command has no place for. Value-flags consume the next token ONLY if it exists
// and is not itself a flag, so `add --title --priority Major` still leaves
// --title empty for its own `if (!f.title)` check instead of taking "--priority"
// as the title (T-0054); a 'bool' flag never consumes anything, so `status
// --force T-0007 review` reads the same as `status T-0007 review --force`.
function parseArgs(name, argv) {
  const spec = SPECS[name];
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const flag = token.slice(2);
    // hasOwn, not `in`: `--constructor` and `--toString` are inherited from
    // Object.prototype and would otherwise pass for flags the command declares.
    if (!Object.hasOwn(spec.flags, flag)) {
      const known = Object.entries(spec.flags)
        .map(([f, kind]) => {
          if (kind === 'value') return `--${f} <value>`;
          if (kind === 'values') return `--${f} <value> (repeatable)`;
          return `--${f}`;
        })
        .join(', ');
      dieUsage(
        name,
        `${name} has no flag ${token}`,
        known ? `flags of ${name}: ${known}` : `${name} takes no flags`
      );
    }
    const next = argv[i + 1];
    const takesValue = spec.flags[flag] === 'value' || spec.flags[flag] === 'values';
    let value = '';
    if (takesValue && next !== undefined && !next.startsWith('--')) {
      value = next;
      i++;
    }
    // A repeatable flag collects; every other kind keeps the last occurrence, as
    // it always has. Collecting is the parser's job and not the case block's:
    // the next subcommand that needs a repeatable flag takes it from here
    // instead of writing a second, slightly different accumulator (T-0303).
    if (spec.flags[flag] === 'values') (flags[flag] ||= []).push(value);
    else flags[flag] = value;
  }
  if (positional.length > spec.args.length) {
    const takes = spec.args.length
      ? `takes ${spec.args.length} argument${spec.args.length === 1 ? '' : 's'} (${spec.args.join(' ')})`
      : 'takes no positional arguments';
    const extra = positional.slice(spec.args.length).map(quote).join(' ');
    dieUsage(
      name,
      `${name} ${takes} and got ${positional.length}; nothing here reads ${extra}`,
      spec.hint ? spec.hint(positional) : ''
    );
  }
  return { flags, positional };
}

// Every --label occurrence of a query command, read into one set of alternatives
// each; the sets are ANDed by the caller. It lives here rather than in `list`
// because `runnable` and `summary` take the same flag (T-0304), and a check
// written three times is a check that will hold in two places (T-0309).
//
// normalizeLabels is the reader the label field, the `labels` subcommand and the
// endpoint all share - a fourth way of splitting a label list is how the four
// would come to disagree about "UI " (T-0279). What it also does is enforce
// MAX_LABELS, and that cap is a rule about what a TASK may carry, not about how
// many alternatives a query may ask about: asking "any of these nine" is
// meaningful, and truncating it to eight returns FEWER tasks with exit 0 and
// nothing said - the one shape of wrong answer a machine consumer cannot detect.
// So the invariant is: no alternative that COULD have matched a task may be
// dropped without saying so.
//
// Hence the count below is of names that could have matched, and the rule for
// "could have matched" is normalizeLabels's own, applied per item: a name it
// drops for being over MAX_LABEL_LEN is not counted, because the write side caps
// length too, so no task carries such a name and dropping it changes no result.
// Duplicates and blanks collapse for the same reason - `--label ui,ui` is one
// alternative and always was. Only the comma is read here, and only because the
// format defines it as the separator (a name may not contain one).
// One `--evidence` argument of `review-record`, read into the reference a row
// stores (T-0384).
//
// The grammar is `<type>:<ref>`, and for `artifact` a trailing `@<commit>`,
// because a path is evidence only together with the commit it is read at.
//
// There is deliberately NO place in it for an epistemic class. The class is a
// property of the type (EVIDENCE_CLASSES) and is derived on every read, so a
// writer reaching for one has nowhere to put it: `report:x:OBSERVED` records a
// reference of type `report` whose ref happens to read "x:OBSERVED", and it is
// REPORTED, visibly and unpromotably. That is what stops "reported" from being
// upgraded to "observed" by whoever is typing.
//
// What is checked here is the SHAPE, never the existence of the thing pointed
// at: resolving a session id or a commit is the job of the systems that hold
// them, and a record that resolved its own references would be the second source
// of truth this card exists not to build.
function evidenceRef(spec) {
  const raw = String(spec == null ? '' : spec).trim();
  const types = () => EVIDENCE_TYPES.map((t) => `${t} (${EVIDENCE_CLASSES[t]})`).join(', ');
  const colon = raw.indexOf(':');
  if (colon === -1)
    dieUsage('review-record', `--evidence takes <type>:<ref>, and ${quote(raw)} names no type`, `types: ${types()}`);
  const type = raw.slice(0, colon).trim();
  let ref = raw.slice(colon + 1).trim();
  if (!EVIDENCE_TYPES.includes(type))
    dieUsage('review-record', `${quote(type)} is not an evidence type`, `types: ${types()}`);
  if (!ref) dieUsage('review-record', `--evidence ${quote(raw)} names a ${type} and nothing to point at`);
  let at = '';
  if (type === 'artifact') {
    // The LAST @: a path may contain one, a commit may not.
    const cut = ref.lastIndexOf('@');
    const commit = cut === -1 ? '' : ref.slice(cut + 1).trim();
    if (cut < 1 || !commit)
      dieUsage(
        'review-record',
        'an artifact is evidence only together with the commit it is read at',
        `--evidence artifact:${ref}@<commit>`
      );
    at = commit;
    ref = ref.slice(0, cut).trim();
  }
  return { type, ref, at };
}

function labelSetsOf(name, values) {
  const sets = [];
  for (const raw of values || []) {
    const kept = normalizeLabels(raw);
    // A label that matches nothing is a valid query with an empty answer; a
    // --label carrying no name at all is a malformed call, and the difference
    // matters to a script that checks the exit code (T-0220).
    if (kept.length === 0)
      dieUsage(
        name,
        `--label needs at least one label name, got ${quote(raw)}`,
        'each --label is a comma-separated set of names: --label ui,docs; repeat the flag to require both sets'
      );
    const usable = new Set();
    for (const item of String(raw).split(',')) {
      const [only] = normalizeLabels(item);
      if (only) usable.add(only);
    }
    if (usable.size > kept.length)
      dieUsage(
        name,
        `--label takes at most ${MAX_LABELS} names in one set, got ${usable.size}: ${quote(raw)}`,
        `${MAX_LABELS} is what a task's own label list may carry, and this filter reads a set by the ` +
          'same rules; a longer one would be truncated, and a truncated set answers with fewer tasks and exit 0'
      );
    sets.push(kept);
  }
  return sets;
}

// The label query written out in one line. `summary`'s document carries the
// query twice on purpose (T-0310): `labels` is the machine's copy, nested so
// that `--label a --label b` and `--label a,b` cannot collapse onto the same
// document, and this is the copy a human can read once it has been printed into
// a report, where [["a"],["b"]] and [["a","b"]] are two shapes nobody tells
// apart at a glance. Parentheses go only where they change the reading.
function renderLabelQuery(labelSets) {
  if (labelSets.length === 0) return 'every task';
  return labelSets
    .map((set) => {
      const alternatives = set.join(' OR ');
      return labelSets.length > 1 && set.length > 1 ? `(${alternatives})` : alternatives;
    })
    .join(' AND ');
}

// The tasks a query command answers about. `list`, `runnable` and `summary` all
// select through this one function (T-0304), so --label and --status cannot come
// to mean three slightly different things.
//
// `known` is BOTH files whatever was selected: a `depends` entry may point across
// the archive border, and resolving a prerequisite that was closed and then
// archived against the live backlog alone would report it as blocking forever.
// It is the same set withArchived() builds for the ready -> in_progress guard.
function selectTasks(name, f, includeArchived) {
  const labelSets = labelSetsOf(name, f.label);
  const archived = fs.existsSync(ARCHIVE) ? readArchivedTasks(BACKLOG) : [];
  const live = readTasks();
  // Whether the archive is in scope is the CALLER's decision and no longer a
  // flag's (T-0310): `list` leaves it to --all, `runnable` never wants it because
  // nothing closed is `ready`, and `summary` always does because a finished
  // scope is precisely where the archive is. What has not changed is why the
  // planning commands leave it out - everything in it is closed, and no one
  // plans work from a done task. The board, read by a human, shows all of them.
  const tasks = (includeArchived ? archived : []).concat(live);
  const selected = tasks.filter(
    (t) =>
      (!f.status || t.status === f.status) &&
      // Compared as written, as everywhere else: `ui` and `UI` are two labels.
      labelSets.every((set) => t.labels.some((label) => set.includes(label)))
  );
  return { tasks: selected, known: live.concat(archived), archived, labelSets };
}

// The one thing `list` says besides its answer. Said out loud, not silently
// omitted (T-0161's rule): with the closed tasks moved out, `list --status done`
// prints nothing at all, and a reader who is not told why would conclude the
// tasks are gone. On stderr, where it has always been, so --json leaves stdout
// parseable whole.
//
// `runnable` and `summary` no longer print it, for opposite reasons and neither
// of them an omission (T-0310): `summary` counts the archive, so there is
// nothing it is leaving out; `runnable` could never have answered with a closed
// task, so archiving changes its answer by nothing at all. The note also names
// --all, which both commands now refuse.
function warnArchived(f, archived) {
  if ('all' in f || archived.length === 0) return;
  const s = archived.length === 1 ? '' : 's';
  console.error(`(${archived.length} closed task${s} in ${rel(ARCHIVE)}; --all includes them)`);
}

// "May this task be started", asked of a set. There is exactly ONE definition of
// it in this product and this is not a second: `ready` is the lifecycle's own
// name for "briefed and waiting", and blockingDependencies() is the function the
// board's blocked marker, the drag of T-0084 and this CLI's own ready ->
// in_progress guard already go through. A rule restated here would be the
// fourth copy, which is how two answers to one question start to disagree
// (T-0171).
function runnableTasks(tasks, known) {
  return tasks.filter((t) => t.status === 'ready' && blockingDependencies(t, known).length === 0);
}

// ---------- acting through a running board (T-0319, T-0320) ----------
//
// `start` and `review-start` are CLIENTS of actions the board already performs,
// and they implement none of what they appear to check. POST /api/task/:id/start
// applies the `ready` gate, the dependency gate (against live AND archived
// tasks), the transition and the worktree-isolated worker session;
// POST /api/task/:id/review requires `review`, starts the review session, and
// writes nothing at all - no status, no merge, nothing past the verdict section
// the session itself appends (T-0117, T-0122). None of that lives in the browser,
// so a second implementation here would be a second set of rules to keep in step
// - the one thing this pair exists not to be. The two differ in one field of the
// table below and in nothing else.
//
// Why a board is REQUIRED rather than convenient: a session does not outlive the
// board process (server/sessions.js marks what it finds at start-up as
// `interrupted`). A CLI that spawned one itself would orphan it, so with no board
// running these commands refuse and write nothing.

// Every outcome, mapped once to the exit code a shell reads and to the `reason`
// a --json consumer reads. The table itself is server/boardstatus.js's
// BOARD_EXITS since T-0326, because `briefboard stop` raises three of the same
// reasons and a second numbering is how two commands come to disagree about what
// exit 3 means.
const { BOARD_EXITS: DISPATCH_EXITS } = require('../server/boardstatus.js');

// What each command posts to, what the board's meta calls the session it would
// start, and whether the action moves the card. This table IS the difference
// between the two: everything below it is shared.
//
// `orchestrator` is not a slip for the review command. T-0305 renamed the
// VARIABLE to BRIEFBOARD_REVIEW_CMD and deliberately left the session KIND alone,
// because the kind is written into the registry, into log file names and into
// what `sessions` prints - and the meta reports kinds. Do not "fix" that here.
// What a call with no task is missing, in the command's own words: `start` takes
// a task, `review-start` reviews one, `rework` sends one back, `resume` picks one
// back up (T-0269).
const DISPATCH_VERB = {
  start: 'start',
  'review-start': 'review',
  rework: 'send back for rework',
  resume: 'resume',
};

// `moves` is the one line of this table that is not a name, and `resume` is the
// second command to answer it `false`: it starts a worker on a card that is
// already `in_progress` and writes no status at all, so the sentence it prints
// must not draw an arrow. `review-start` says the same about the review session
// for a different reason - that session sets no status either (T-0122).
const DISPATCH = {
  start: { action: 'start', metaKey: 'worker', what: 'worker session', moves: true },
  'review-start': { action: 'review', metaKey: 'orchestrator', what: 'review session', moves: false },
  rework: { action: 'rework', metaKey: 'worker', what: 'worker session', moves: true },
  resume: { action: 'resume', metaKey: 'worker', what: 'worker session', moves: false },
};

// The variable a refusal has to name. sessions.js owns ENV_NAMES and does not
// export it, and server/sessions.js is not these cards' to change, so the worker
// one is written out; the review pair IS exported, and both names are given
// because either of them configures it (T-0305).
function envNameOf(name) {
  if (DISPATCH[name].metaKey === 'worker') return 'BRIEFBOARD_WORKER_CMD';
  const { REVIEW_ENV, LEGACY_REVIEW_ENV } = require('../server/sessions.js');
  return `${REVIEW_ENV} (or ${LEGACY_REVIEW_ENV})`;
}

// The one board to post to, or the refusal that there is not exactly one. The
// DECISION is chooseBoard() in server/boardstatus.js - the same one `stop` makes
// (T-0326) - and only the wording is here: a dispatch that will not guess and a
// stop that will not guess are different sentences about one reading.
function dispatchBoard(name) {
  const { boardOrigin, chooseBoard } = boardStatus();
  const sel = chooseBoard(ROOT);
  const { traced, untraced, dir, registry, since, found } = sel;
  if (sel.reason === 'no-board') {
    return {
      reason: 'no-board',
      error: `no board is running for this project: no live entry in ${rel(dir)}, and no session running either`,
      hint:
        `${name} posts to a running board, and a session cannot outlive the board that started it — ` +
        `start one in ${ROOT} (briefboard serve) and run this again. Nothing was written.`,
    };
  }
  if (sel.reason === 'ambiguous-board') {
    const listed = traced
      .map((b) => `pid ${b.pid}${b.port ? ` on ${b.host}:${b.port}` : ' (address unknown)'}`)
      .concat(untraced.map((pid) => `pid ${pid} (address unknown)`))
      .join(', ');
    return {
      reason: 'ambiguous-board',
      error: `${found} boards are running for this project: ${listed}`,
      hint: `${name} will not guess which of them this dispatch belongs to; stop the ones you do not mean. Nothing was written.`,
      boards: traced
        .map((b) => ({ pid: b.pid, url: b.port ? boardOrigin(b) : null }))
        .concat(untraced.map((pid) => ({ pid, url: null }))),
    };
  }
  if (sel.reason === 'board-unreachable') {
    const { board, pid } = sel;
    return {
      reason: 'board-unreachable',
      error: `a board is running for this project (pid ${pid}) but its trace records no address`,
      hint:
        board
          ? `${rel(board.file)} carries no port, so there is nothing to post to; restart the board. Nothing was written.`
          : `${rel(registry)} has a session it started still running, and it left no ${rel(dir)} entry — ` +
            `it predates briefboard ${since}, and such a board cannot say where it listens. Restart it. Nothing was written.`,
    };
  }
  return { board: { pid: sel.pid, url: sel.url } };
}

// How long the board may take to answer, and not a number of its own: /start
// takes the backlog lock, then runs `git worktree add`, then the project's setup
// command, and answers only once all three are done. So the bound is the sum of
// the three the SERVER itself allows (LOCK + WORKTREE_ADD + SETUP). A CLI that
// gave up sooner would report a failure while the board was still doing exactly
// what it is meant to do — that is the whole reason this is derived and not
// chosen.
function boardTimeoutMs() {
  const { SETUP_TIMEOUT_MS, WORKTREE_ADD_TIMEOUT_MS } = require('../server/sessions.js');
  return (
    resolveLockTimeout(process.env.BRIEFBOARD_LOCK_TIMEOUT_MS) + WORKTREE_ADD_TIMEOUT_MS + SETUP_TIMEOUT_MS
  );
}

// node:http rather than fetch, for two reasons measured here. `agent: false`
// opens a connection that is closed with the answer, so this process has nothing
// left to keep its event loop alive and exits on its own - and it must exit on
// its own: calling process.exit() while fetch's pooled socket was still being
// torn down aborted node itself on Windows (`!(handle->flags & UV_HANDLE_CLOSING)`
// in libuv's win/async.c), which turned a SUCCESSFUL start into exit code
// 0xC0000409. Second, the timeout below is an INACTIVITY one on the socket,
// which is exactly the shape of this wait: the board sends nothing at all while
// it writes a worktree, so a total deadline would have to be guessed while this
// one is the thing it bounds.
function boardRequest(url, { method }) {
  return new Promise((resolve, reject) => {
    const budget = boardTimeoutMs();
    const req = http.request(url, { method, agent: false, timeout: budget }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(text);
        } catch {
          /* a body that is not JSON is reported as the text it was */
        }
        resolve({ status: res.statusCode, body, text });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`no answer, and none for ${budget} ms`)));
    req.on('error', reject);
    req.end();
  });
}

// Which refusal the server just made — read from the `reason` field every
// dispatch endpoint now answers with (T-0323), and from NO server prose at all.
//
// This used to match /unfinished dependencies/ against the server's own English,
// because /start and /review sent `{error}` alone while /done and
// /remove-worktree already sent `{error, reason}`. /start can refuse with 409 for
// two different reasons — the `ready` gate and the dependency gate — so that
// regexp was the only thing telling them apart, and rewording one sentence in
// server/server.js would have silently turned this command's `blocked` (exit 8)
// into `bad-status` (exit 7) with every test still green. Do not reintroduce a
// message match here; tests/task-cli-dispatch.test.js reworded both messages and
// asserts the codes do not move.
//
// The status fallback below is not prose — it is the HTTP code, which is part of
// the contract. It stands for a board older than this CLI, or one answering a
// 409 whose class this side does not know: `bad-status` is then the honest
// generic, and an unmappable `reason` is treated as no reason at all rather than
// trusted into a code the table cannot explain.
function classifyRefusal(res) {
  const said = res.body && res.body.reason;
  if (said && Object.prototype.hasOwnProperty.call(DISPATCH_EXITS, said)) return said;
  if (res.status === 404) return 'no-task';
  if (res.status === 409) return 'bad-status';
  return 'board-error';
}

// The end of every path through this command: one document under --json, one
// line otherwise, and the exit code the table gives the reason.
//
// `process.exitCode`, never process.exit(): the request above has just closed a
// socket, and exiting on top of that teardown is what aborted node on Windows.
// Nothing here holds the loop open, so the process leaves with this code by
// itself, and everything already written to stdout is flushed on the way.
function dispatchEnd(doc, human, wantJson) {
  if (wantJson) console.log(JSON.stringify(doc, null, 2));
  else if (doc.ok) console.log(human);
  else {
    console.error('ERROR: ' + human);
    if (doc.hint) console.error('  ' + doc.hint);
  }
  process.exitCode = doc.exit;
}

function dispatchRefusal(name, id, refusal, board, wantJson) {
  dispatchEnd(
    {
      ok: false,
      command: name,
      id,
      reason: refusal.reason,
      exit: DISPATCH_EXITS[refusal.reason],
      error: refusal.error,
      ...(refusal.hint ? { hint: refusal.hint } : {}),
      ...(refusal.http ? { http: refusal.http } : {}),
      ...(refusal.boards ? { boards: refusal.boards } : {}),
      ...(board ? { board } : {}),
    },
    refusal.error,
    wantJson
  );
}

async function runDispatch(name, id, wantJson) {
  const spec = DISPATCH[name];
  const found = dispatchBoard(name);
  if (found.reason) {
    dispatchRefusal(name, id, found, null, wantJson);
    return;
  }
  const { board } = found;

  // Before posting, never after: with no command configured the board's own drag
  // still moves the card and starts nothing, deliberately, so a person can take a
  // task and work by hand (T-0084). The CLI's contract is stricter by declining
  // sooner rather than by behaving differently — the shared endpoint is untouched.
  let meta;
  try {
    meta = await boardRequest(`${board.url}/api/board`, { method: 'GET' });
  } catch (e) {
    dispatchRefusal(
      name,
      id,
      { reason: 'board-error', error: `board pid ${board.pid} at ${board.url} did not answer: ${e.message}` },
      board,
      wantJson
    );
    return;
  }
  const sessions = (meta.body && meta.body.sessions) || {};
  if (meta.status !== 200 || sessions[spec.metaKey] !== true) {
    if (meta.status !== 200) {
      dispatchRefusal(
        name,
        id,
        {
          reason: 'board-error',
          error: `board pid ${board.pid} answered ${meta.status} for /api/board`,
          http: meta.status,
        },
        board,
        wantJson
      );
      return;
    }
    dispatchRefusal(
      name,
      id,
      {
        reason: 'not-configured',
        error: `this board starts no ${spec.what}: it reports sessions.${spec.metaKey} as not configured`,
        hint: `set ${envNameOf(name)} for the board and restart it. Nothing was written.`,
      },
      board,
      wantJson
    );
    return;
  }

  let res;
  try {
    res = await boardRequest(`${board.url}/api/task/${id}/${spec.action}`, { method: 'POST' });
  } catch (e) {
    dispatchRefusal(
      name,
      id,
      { reason: 'board-error', error: `board pid ${board.pid} at ${board.url} did not answer: ${e.message}` },
      board,
      wantJson
    );
    return;
  }
  if (res.status !== 200) {
    dispatchRefusal(
      name,
      id,
      {
        reason: classifyRefusal(res),
        error: String((res.body && res.body.error) || res.text || `board answered ${res.status}`),
        http: res.status,
      },
      board,
      wantJson
    );
    return;
  }

  // A 200 means the ACTION was performed — for `start` that includes the
  // transition, for `review-start` it never does — and `session` says separately
  // whether an agent is running. They are reported apart because they can differ,
  // and a dispatcher that read exit 0 while nothing was started would believe work
  // is under way that is not.
  const answer = res.body || {};
  const session = String(answer.session || '');
  const doc = {
    ok: session === 'started',
    command: name,
    id,
    status: answer.status,
    // Only `rework` sends one, and it is passed on rather than counted here: the
    // board derives it from the description under its own lock, and a second
    // derivation on this side could answer a question about a file that has
    // moved since (T-0329).
    ...(answer.round === undefined ? {} : { round: answer.round }),
    ...(answer.profile === undefined ? {} : { profile: answer.profile }),
    session,
    board,
  };
  const where = `board pid ${board.pid} at ${board.url}`;
  // The one sentence the two actions cannot share, because the fact differs: an
  // arrow says the card moved, and `review-start` must never draw one — the whole
  // promise of the review session is that it leaves the status alone (T-0122).
  const moved = spec.moves ? `${id} -> ${answer.status}` : `${id} still ${answer.status}`;
  if (session === 'started') {
    doc.exit = 0;
    dispatchEnd(doc, `${moved}, ${spec.what} started (${where})`, wantJson);
    return;
  }
  const reason = session === 'already-running' ? 'already-running' : 'session-failed';
  doc.reason = reason;
  doc.exit = DISPATCH_EXITS[reason];
  // What the board DID do is said in the same breath as what it did not: after
  // `start` the status has changed, and a refusal-looking line that hid that would
  // send the reader looking for a card which has already moved.
  doc.error = `${moved}, but no ${spec.what} started: ${session}`;
  dispatchEnd(doc, doc.error, wantJson);
}

// What `release-session` leaves with (T-0406). Its own table and not
// BOARD_EXITS: every code in that one classifies what a BOARD said over HTTP,
// and this command speaks to no board — that is the whole situation it is for.
// Borrowing those numbers would give a caller a code whose documented meaning
// names a conversation that never happened.
const RELEASE_EXITS = {
  // Nothing pins the task, so there was nothing to release. A refusal and not a
  // success: the caller asked for a release and did not get one, and an exit 0
  // here would read in a script as "the pin is gone because I cleared it"
  // (T-0220). The line says which of the two it is.
  'no-record': 2,
  // The token AGREES: that board is the process holding the pid, so the session
  // is live. The one refusal this command exists to make.
  'board-alive': 3,
  // A releasable record and no --confirm. Nothing was written.
  'not-confirmed': 4,
  'registry-unreadable': 5,
  // Another writer held the registry lock past the budget (T-0385). Nothing was
  // written, and the same call can simply be made again.
  'registry-locked': 6,
  'write-failed': 7,
};

// The facts the card requires this command to name about the record it is acting
// on, in one place so the refusal and the release say them identically. Every
// one of them is something a person cannot check from the outside: the pid is
// held by a stranger, the token's answer is computed, and the log is the only
// evidence of what ran.
function releaseLines(s) {
  const started = s.startedAt ? localStamp(new Date(s.startedAt)) : '(no start recorded)';
  return [
    `  board pid ${s.board} — ${termSafe(s.kind) || '(kind not recorded)'} session started ${started}`,
    `  identity token: ${s.verdict} (${s.tokenReason}) — ${s.explanation}`,
    `  board entry: ${s.boardTrace ? termSafe(s.boardTrace) : '(the record names none)'}`,
    `  log: ${s.logPath ? termSafe(s.logPath) : '(the record names none)'}`,
  ];
}

// One document under --json, the same facts as lines otherwise, and the exit
// code the table gives the reason (T-0304's contract). A refusal goes entirely
// to stderr, including its detail lines: a caller reading stdout must not find
// a description of a record that was left exactly as it was.
function releaseEnd(doc, lines, wantJson) {
  if (wantJson) console.log(JSON.stringify(doc, null, 2));
  else if (doc.ok) for (const line of lines) console.log(line);
  else {
    console.error('ERROR: ' + lines[0]);
    for (const line of lines.slice(1)) console.error(line);
    if (doc.hint) console.error('  ' + doc.hint);
  }
  process.exitCode = doc.exit;
}

const [cmd, ...rest] = process.argv.slice(2);

// Mutating commands (add/status/brief) run their read-modify-write inside
// updateBacklog(), which holds a cross-process lock and reads the freshest
// snapshot before writing - so a concurrent server/CLI write is never lost
// (T-0046). Wrap the call so a CliError thrown to abort the mutation becomes a
// normal die() with exit code 1, after the lock has been released.
function withUpdate(mutate) {
  try {
    return updateBacklog(BACKLOG, mutate);
  } catch (e) {
    // The narrower class first: it is a CliError too, and the order is what
    // decides whether the usage line is printed.
    if (e instanceof CliUsageError) dieUsage(cmd, e.message);
    if (e instanceof CliError) die(e.message);
    throw e;
  }
}

switch (cmd) {
  case 'insights': {
    const { positional: [action], flags } = parseArgs(cmd, rest);
    if (!['enable', 'disable', 'status', 'prune'].includes(action) || ('project' in flags && (action !== 'enable' || !flags.project))) {
      dieUsage(cmd, 'choose an action; --project attaches an existing project identity when enabling');
    }
    const insights = require('../server/insights.js');
    try {
      let result;
      if (action === 'enable') result = await insights.enrollInsights(ROOT, { projectId: flags.project });
      if (action === 'disable') result = { disabled: await insights.disableInsights(ROOT) };
      if (action === 'prune') result = await insights.pruneInsights();
      if (action === 'status') {
        const enrollment = await insights.getEnrollment(ROOT);
        const { health } = await insights.readInsights();
        result = { enabled: Boolean(enrollment), projectId: enrollment?.projectId ?? null, dataDirectory: insights.dataRoot(), health };
      }
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      fail(error.insightsReason ?? 'Insights store unavailable');
    }
    break;
  }
  case 'add': {
    const { flags: f } = parseArgs(cmd, rest);
    // Flag-level check first, so a missing --title names the flag the user
    // forgot. The shared helper re-checks the title itself (see addTask) and is
    // what catches a whitespace-only value.
    if (!f.title) dieUsage(cmd, '--title is required');
    const desc = f.desc === '-' ? readStdinValue(cmd, '--desc') : f.desc;
    // The same rules the `labels` subcommand applies, from the same helper in
    // server/parser.js - down to the empty-value refusal, so a name this file
    // cannot carry is refused BEFORE anything is written and `--labels` typed
    // with nothing after it is not silently an unlabelled task (T-0282).
    let labels = [];
    if ('labels' in f) {
      try {
        labels = checkLabels(f.labels);
      } catch (e) {
        // The message comes from the shared helper, which does not know which
        // subcommand asked - so the usage line is added here, where that is
        // known. A name this file cannot carry is a wrong call like any other
        // (T-0284).
        dieUsage(cmd, e.message);
      }
      if (labels.length === 0)
        dieUsage(cmd, '--labels needs a comma-separated list of labels (leave it out for none)');
    }
    // Id allocation, defaults and the write itself live in server/parser.js
    // (addTask), shared with the server's POST /api/task - the CLI must not keep
    // its own copy of that logic. addTask does its own locked read-modify-write,
    // so no withUpdate() wrapper here; a thrown error means nothing was written.
    let id;
    try {
      id = addTask(BACKLOG, {
        title: f.title,
        type: f.type,
        priority: f.priority,
        description: desc,
        labels,
      });
    } catch (e) {
      dieUsage(cmd, e.message);
    }
    console.log(id);
    break;
  }

  case 'status': {
    const { flags: f, positional } = parseArgs(cmd, rest);
    const [id, status] = positional;
    const force = 'force' in f;
    // The id is checked first and refused in its own words: without this a bare
    // `status` answers about the value of an argument the reader never reached,
    // so "no arguments at all" and "a task with no status" were one message, and
    // neither carried the usage line (T-0273).
    if (!id) dieUsage(cmd, 'status needs the task whose status is being set');
    if (!STATUSES.includes(status)) dieUsage(cmd, `status must be one of: ${STATUSES.join(', ')}`);
    const changed = withUpdate((tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) failMissing(id);
      // A same-status write is a no-op that touches NOTHING (T-0391). This comment
      // has always said "idempotent no-op"; the code below it did not - the `closed`
      // assignment ran whether the status changed or not, so re-issuing `status <id>
      // done` on a card already done replaced its closing stamp with today's. An
      // ordinary retry was enough, and the old date went without a trace: no record
      // is appended the way a priority change appends one, and `validate` checks the
      // shape of `closed`, never its relationship to anything.
      //
      // Returning here rather than guarding that one assignment is the point: the
      // rule is the WRITE, not the field. Everything below is now reached only by a
      // real transition, so nothing added to this branch later can start writing on
      // a retry either - and recordReviewExit's silence in the same-status case
      // stops being an accident of `t.status !== 'review'` and becomes the reason it
      // is not called. The two preconditions below are skipped for the same reason:
      // they qualify a state this command is about to create, and a no-op creates
      // none. A briefless card sitting in `ready` is real, but it is `validate`'s to
      // report - refusing to do nothing does not fix it.
      //
      // --force does NOT re-close an already-closed card, deliberately. Here it
      // means one thing, "bypass the lifecycle graph" (see the warning below), and a
      // same-status write crosses no edge of that graph. It could not do the job
      // anyway: the only value it can write is today(), and a `closed` date worth
      // correcting is rarely wrong by not being today. A wrong stamp is fixed where
      // it is written - the `- closed:` line in doc/backlog.md (or in the archive),
      // in the format agents/PROTOCOL.md gives and `validate` checks - by an edit
      // that states the right date instead of guessing it.
      if (status === t.status) return false;
      const allowed = TRANSITIONS[t.status] || [];
      if (force) {
        console.error(`WARNING: forced transition ${t.status} -> ${status} (bypasses lifecycle graph)`);
      } else if (!allowed.includes(status)) {
        fail(`invalid transition ${t.status} -> ${status} for ${id}; allowed from ${t.status}: ${allowed.length ? allowed.join(', ') : '(none — terminal status)'} (for manual correction: --force)`);
      }
      // The "ready requires a brief" rule is a format invariant, not a transition,
      // so it holds even under --force.
      if (status === 'ready' && t.briefs.length === 0)
        fail(`cannot move ${id} to ready: it has no briefs (first run tools/task.mjs brief ${id} <slug>)`);
      // Dependency gate (T-0087). Exactly ready -> in_progress, i.e. starting the
      // implementation: refining and briefing a task whose prerequisite is still
      // open is normal and often how the dependency is discovered, and
      // review -> in_progress is rework of something already started. The rule
      // itself lives in server/parser.js so the server can apply the same one.
      if (status === 'in_progress' && t.status === 'ready') {
        const known = withArchived(tasks);
        const blocking = blockingDependencies(t, known);
        if (blocking.length) {
          const listed = blocking
            .map((depId) => {
              const dep = known.find((x) => x.id === depId);
              return `${depId} (${dep ? dep.status : 'not found'})`;
            })
            .join(', ');
          if (force) {
            console.error(`WARNING: forced start of ${id} with unfinished dependencies: ${listed}`);
          } else {
            fail(`cannot start ${id}: unfinished dependencies: ${listed} (for manual override: --force)`);
          }
        }
      }
      // The transition out of review, written down before it is performed
      // (T-0348). Here rather than only in the board's /rework because this
      // command is the OTHER way a card leaves review, and a record kept by one
      // of two paths is a record nobody can read.
      recordReviewExit(t, status);
      t.status = status;
      t.closed = status === 'done' || status === 'cancelled' ? today() : '';
      return true;
    });
    // A no-op says so. Printing `${id} -> ${status}` either way is how a retry gets
    // read - by a person, and by an orchestrator reading a log - as having moved
    // something; the arrow is kept for the transitions that happened.
    console.log(changed ? `${id} -> ${status}` : `${id} already ${status} (unchanged)`);
    break;
  }

  // The one field that could not be corrected after filing (T-0302), and the
  // one most likely to be wrong there: a priority is chosen when the least is
  // known about a task - often by a worker filing a finding it cannot stop to
  // investigate - while refinement is where it is understood, and "this is
  // worse than it looked" is a normal outcome of understanding it. Until this
  // existed, raising one meant `sed -i` over the task header, on the line
  // parseBacklog is strictest about.
  case 'priority': {
    const { positional } = parseArgs(cmd, rest);
    const [id, priority] = positional;
    // Id first, so a bare `priority` names the argument that is missing instead
    // of answering about a value the reader never reached - the distinction
    // T-0273 drew for `status`, which this command is modelled on.
    if (!id) dieUsage(cmd, 'priority needs the task whose priority is being set');
    // The same list `add --priority` validates against, imported rather than
    // retyped: a second copy of the five names is a copy that drifts.
    if (!PRIORITIES.includes(priority))
      dieUsage(cmd, `priority must be one of: ${PRIORITIES.join(', ')}`);
    const before = withUpdate((tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) failMissing(id);
      const previous = t.priority;
      // Setting the value it already has changes nothing, so it records
      // nothing: a trace line reading `Major -> Major` is noise in the one
      // place that has to stay readable. Not an error either - the caller asked
      // for a state the task is already in.
      if (previous === priority) return previous;
      t.priority = priority;
      // Where the tool already puts its traces, through the same append path
      // `note` uses - so an isolated worker writing to the shared backlog
      // behaves identically. Text in the description and not a new backlog
      // field: a field is a compatibility question between two parser versions,
      // and PROTOCOL already requires unknown text to survive a round-trip.
      t.description = appendDescriptionSection(
        t.description,
        'Priority changes',
        `${previous} -> ${priority} (${today()})`
      );
      return previous;
    });
    console.log(
      before === priority
        ? `${id} priority: ${priority} (unchanged)`
        : `${id} priority: ${before} -> ${priority}`
    );
    break;
  }

  case 'depends': {
    const { flags: f, positional } = parseArgs(cmd, rest);
    const [id, listRaw] = positional;
    const clear = 'clear' in f;
    if (!id) dieUsage(cmd, 'depends needs the task whose prerequisites are being set');
    // The whole list is replaced, never appended to: a prerequisite list is
    // short, and "here is what it is now" is easier to predict than add/remove.
    // The word "set" in the docs states that, but only to someone reading them at
    // the moment they add a second prerequisite in a second call - so the command
    // says out loud what it dropped instead (see below).
    const wanted = clear || !listRaw ? [] : listRaw.split(',').map((s) => s.trim()).filter(Boolean);
    if (!clear && wanted.length === 0)
      dieUsage(cmd, 'depends needs either a comma-separated list of task ids or --clear');
    const { before, deps } = withUpdate((tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) failMissing(id);
      const known = withArchived(tasks);
      const unique = [];
      for (const depId of wanted) {
        // A token that is not a task id at all is a wrong call, not a state the
        // repository is in - exactly like `link`'s malformed brief id, which has
        // printed the usage line since T-0267 (T-0284). Its two neighbours below
        // stay state refusals: a well-formed id that names nothing, and a list
        // that would close a cycle, are both facts about the backlog.
        if (!TASK_ID_RE.test(depId)) failUsage(`"${depId}" is not a task id (expected T-NNNN)`);
        if (depId === id) fail(`${id} cannot depend on itself`);
        if (!known.some((x) => x.id === depId)) fail(`task ${depId} not found`);
        if (!unique.includes(depId)) unique.push(depId);
      }
      const previous = t.depends.slice();
      t.depends = unique;
      // Refuse here rather than let `validate` fail later on a file we wrote.
      // Only a cycle running through this task is ours to report; a pre-existing
      // one elsewhere is validate's business, not a reason to block this edit.
      const cycle = dependencyCycles(known).find((c) => c.includes(id));
      if (cycle) fail(`that would create a dependency cycle: ${cycle.join(' -> ')}`);
      return { before: previous, deps: unique };
    });
    console.log(`${id} depends: ${deps.length ? deps.join(', ') : '(none)'}`);
    // Naming what was thrown away is the only moment the replacement is visible:
    // someone adding a second prerequisite in a separate call gets exactly the
    // output of someone who set the list on purpose, and loses the first one
    // without a trace. Printed only when something was actually lost - a list
    // rewritten to itself, or set on a task that had none, replaced nothing.
    const lost = before.filter((d) => !deps.includes(d));
    if (lost.length && deps.length) {
      const union = before.concat(deps.filter((d) => !before.includes(d)));
      console.log(`  (dropped: ${lost.join(', ')} — depends SETS the whole list, it never adds to it)`);
      console.log(`  (to keep them, name them too: node tools/task.mjs depends ${id} ${union.join(',')})`);
    } else if (lost.length) {
      console.log(`  (dropped: ${lost.join(', ')})`);
    }
    break;
  }

  case 'labels': {
    const { flags: f, positional } = parseArgs(cmd, rest);
    const [id, listRaw] = positional;
    const clear = 'clear' in f;
    if (!id) dieUsage(cmd, 'labels needs the task whose labels are being set');
    // Replaced, never appended to, exactly like `depends` - and said out loud
    // below, because a second call meaning "add one more" otherwise succeeds
    // silently and takes the first labels with it.
    let wanted = [];
    try {
      // The rules live in server/parser.js, shared with the parser and with
      // POST /api/task/:id/labels: a second reading of them here is how the
      // three would come to disagree about "UI ".
      wanted = clear ? [] : checkLabels(listRaw);
    } catch (e) {
      // Same as in `add`: the helper's message plus the usage line of the
      // command that was actually typed (T-0284).
      dieUsage(cmd, e.message);
    }
    if (!clear && wanted.length === 0)
      dieUsage(cmd, 'labels needs either a comma-separated list of labels or --clear');
    const { before, labels } = withUpdate((tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) failMissing(id);
      const previous = t.labels.slice();
      t.labels = wanted;
      return { before: previous, labels: wanted };
    });
    console.log(`${id} labels: ${labels.length ? labels.join(', ') : '(none)'}`);
    const lost = before.filter((l) => !labels.includes(l));
    if (lost.length && labels.length) {
      const union = before.concat(labels.filter((l) => !before.includes(l)));
      console.log(`  (dropped: ${lost.join(', ')} — labels SETS the whole list, it never adds to it)`);
      console.log(`  (to keep them, name them too: node tools/task.mjs labels ${id} ${union.join(',')})`);
    } else if (lost.length) {
      console.log(`  (dropped: ${lost.join(', ')})`);
    }
    break;
  }

  case 'profile': {
    const { flags: f, positional } = parseArgs(cmd, rest);
    const [id, valueRaw] = positional;
    const clear = 'clear' in f;
    if (!id) dieUsage(cmd, 'profile needs the task whose run profile is being set');
    const wanted = clear || !valueRaw ? '' : valueRaw.trim();
    if (!clear && !wanted) dieUsage(cmd, 'profile needs either a profile name or --clear');
    // The list lives in the environment, exactly as the board reads it, and is
    // parsed by the board's own code — a second reading of BRIEFBOARD_PROFILES
    // here would be a second opinion about which values are legal.
    const { parseProfiles, PROFILES_ENV } = require('../server/sessions.js');
    const profiles = parseProfiles(process.env[PROFILES_ENV]);
    if (wanted) {
      if (!profiles.values.length)
        die(`no run profiles are declared: set ${PROFILES_ENV}, e.g. ${PROFILES_ENV}='deep, fast' (the first is the default)`);
      // A wrong value carries the usage line; the refusal above does not, and
      // that is the difference between them: nothing about the call is wrong
      // there, the environment declares no profiles at all (T-0273).
      if (!profiles.values.includes(wanted))
        dieUsage(cmd, `"${wanted}" is not in ${PROFILES_ENV} (${profiles.values.join(', ')})`);
    }
    withUpdate((tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) failMissing(id);
      t.profile = wanted;
    });
    console.log(`${id} profile: ${wanted || `(default${profiles.default ? ': ' + profiles.default : ''})`}`);
    break;
  }

  case 'brief': {
    const { positional } = parseArgs(cmd, rest);
    const [id, slugRaw] = positional;
    // Without this the lookup below runs on `undefined` and reports "task
    // undefined not found" - a refusal that names the wrong problem and sends
    // the reader looking for a task instead of adding the argument (T-0269).
    // The slug needs no such guard: it deliberately defaults to "brief".
    if (!id) dieUsage(cmd, 'brief needs the task the brief belongs to');
    const slug = (slugRaw || 'brief').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    const file = withUpdate((tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) failMissing(id);
      const nn = String(nextBriefNumber(t)).padStart(2, '0');
      const briefId = `${id}-${nn}`;
      const outFile = path.join(BRIEF_DIR, `${briefId}-${slug}.md`);
      // The disk decides, not the counter: nn comes from the task's briefs list,
      // so a brief written by hand and not yet linked is invisible to it and the
      // very next call lands on top of it (T-0264). By brief id and not by file
      // name, because findBriefFile() resolves an id by prefix - a second
      // T-0007-01-*.md is a second answer to one id, and readdir order decides
      // which the board shows.
      //
      // Refusing rather than taking the next free NN: renumbering would link the
      // task to a fresh empty template and leave the real brief orphaned, and
      // nothing reports that - validate checks link -> file, never file -> link.
      // A legitimate second brief is untouched: with the first linked, nn is 02
      // and no file holds that id.
      const taken = findBriefFile(BRIEF_DIR, briefId);
      if (taken) failBriefTaken(briefId, taken);
      fs.mkdirSync(BRIEF_DIR, { recursive: true });
      try {
        // 'wx' is O_CREAT|O_EXCL: check and create in one operation, so there is
        // no window after the lookup above. Nothing else closes it - the lock
        // updateBacklog holds is on backlog.md and orders briefboard's own
        // writers, not the editor or the agent writing a brief by hand, which is
        // exactly who wrote the file that was lost.
        fs.writeFileSync(
          outFile,
          `# ${briefId} · ${t.title}\n\n## Context\n\n## Solution\n\n## Scope\n\n## Acceptance criteria\n- [ ] \n`,
          { flag: 'wx' }
        );
      } catch (e) {
        if (e.code === 'EEXIST') failBriefTaken(briefId, outFile);
        throw e;
      }
      t.briefs.push(briefId);
      return outFile;
    });
    console.log(file);
    break;
  }

  // The way out of the state that destroyed two finished briefs: the file is on
  // disk, the task does not know it, and before this the only remaining move was
  // to hand-edit the `briefs:` line of doc/backlog.md - which is the file
  // tools/task.mjs exists to keep hands off, and the one a worker isolated in a
  // worktree may not edit at all (T-0079). It reaches the shared backlog through
  // AGENTBOARD_ROOT like every other command here (T-0267).
  case 'link': {
    const { positional } = parseArgs(cmd, rest);
    const [briefId] = positional;
    if (!briefId) dieUsage(cmd, 'link needs the brief id of the file being linked');
    if (!BRIEF_ID_RE.test(briefId))
      dieUsage(
        cmd,
        `${quote(briefId)} is not a brief id (expected T-NNNN-MM)`,
        'the id is the file name without its slug: doc/brief/T-0007-01-some-slug.md is T-0007-01'
      );
    const id = briefId.slice(0, briefId.lastIndexOf('-'));
    // Existence is checked BEFORE the write, not reported after it: a `briefs:`
    // entry that resolves to nothing is exactly what validate's rule 4 reports,
    // and this command must not be a way to create one.
    const file = findBriefFile(BRIEF_DIR, briefId);
    if (!file)
      die(
        `no file in ${rel(BRIEF_DIR)} answers to ${briefId} (expected ${briefId}.md or ${briefId}-<slug>.md)\n` +
          `  link records a file that already exists; to create one: node tools/task.mjs brief ${id} <slug>`
      );
    const already = withUpdate((tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) failMissing(id);
      // One brief id answers to one task. A `briefs:` line is hand-editable, so
      // an id can end up under a task its own prefix does not name; linking it
      // here as well would make two tasks claim one file.
      const other = tasks.find((x) => x.id !== id && x.briefs.includes(briefId));
      if (other)
        fail(
          `${briefId} is already linked by ${other.id}, which is not the task its id names; ` +
            `remove it from ${other.id} first (a brief belongs to one task)`
        );
      if (t.briefs.includes(briefId)) return true;
      t.briefs.push(briefId);
      return false;
    });
    // Said, not silently repeated: a second run leaves the state the caller
    // wanted, and a line identical to the first run's would claim it did the
    // work twice - `briefs:` never gets a duplicate either way.
    console.log(
      already
        ? `${id} already links ${briefId} (${rel(file)})`
        : `${id} += ${briefId} (${rel(file)})`
    );
    break;
  }

  case 'note': {
    const { flags: f, positional } = parseArgs(cmd, rest);
    const [id] = positional;
    if (!id) dieUsage(cmd, 'note needs the task the section is appended to');
    const section = (f.section || '').trim();
    if (!section) dieUsage(cmd, '--section is required, e.g. --section "Worker report"');
    // The only rule the text itself cannot be given: a heading must stay one
    // line. Structure-lookalike lines in the text need no rejection - they are
    // escaped on write like any description (see escapeDescription).
    if (/[\r\n]/.test(section)) dieUsage(cmd, '--section must not contain line breaks');
    if (f.text === undefined) dieUsage(cmd, '--text is required, e.g. --text "..." or --text - for stdin');
    // Multi-line reports are the normal case here, and quoting them through a
    // shell argument is where they get mangled; "-" takes them from stdin whole.
    const text = f.text === '-' ? readStdinValue(cmd, '--text') : f.text;
    if (!text.trim()) dieUsage(cmd, 'nothing to append: the text is empty');
    withUpdate((tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) failMissing(id);
      t.description = appendDescriptionSection(t.description, section, text);
    });
    console.log(`${id} += ### ${section}`);
    break;
  }

  case 'show': {
    // The id is the one bare word, so `show --full T-0007` reads the same as
    // `show T-0007 --full`; --full consumes nothing, so nothing else can be one.
    const { flags: f, positional } = parseArgs(cmd, rest);
    const id = positional[0];
    if (!id) dieUsage(cmd, 'show needs the task to print');
    // Both files, always: a task nobody can find is worse than a task found in
    // the archive, and after an `archive` run most ids live there.
    let t = readTasks().find((x) => x.id === id);
    const fromArchive = t ? null : readArchivedTasks(BACKLOG).find((x) => x.id === id);
    t = t || fromArchive || die(`task ${id} not found (looked in ${rel(BACKLOG)} and ${rel(ARCHIVE)})`);
    const out = { ...t };
    // Which round of work this is, above the first (T-0343). Derived from the
    // description as stored, never from the lean copy below: `--full` must not
    // change the number, and a `show` that reported a different round depending
    // on a display flag would be worse than one that reported none.
    const round = reworkRound(t);
    if (round > 1) out.round = round;
    // What the agents on it have spent, totalled over every session (T-0344).
    // Absent when none ever ran — including for most archived tasks, whose runs
    // the registry evicted long ago.
    const cost = costEntry(readCosts()[t.id]);
    if (cost) out.cost = cost;
    // Where the task was found is part of the answer, in the same way T-0161's
    // `omitted` is: an archived task is closed and is NOT in doc/backlog.md, so
    // nothing can be written to it and its id will never be reused.
    if (fromArchive) {
      out.archived = {
        file: rel(ARCHIVE),
        note:
          `this task is CLOSED and lives in ${rel(ARCHIVE)}, not in ${rel(BACKLOG)}; ` +
          'the archive is read-only - status, note and the board never write there',
      };
    }
    // Worker reports are what a task's description mostly IS (63% of this
    // backlog), and none of the readers of `show` - a worker on rework, a review
    // session, the next briefing - opened the task for them. So they are left
    // out, and the leaving out is part of the answer: a `show` that silently
    // returned less would look exactly like a `show` that returned everything.
    const lean = 'full' in f ? null : stripWorkerReports(t.description);
    if (lean && lean.sections > 0) {
      const plural = lean.sections === 1 ? '' : 's';
      out.description = lean.description;
      out.omitted = {
        sections: lean.sections,
        headings: lean.headings,
        bytes: lean.bytes,
        note:
          `the description above is INCOMPLETE: ${lean.sections} worker-report section${plural} ` +
          `left out. For it as stored: node tools/task.mjs show ${t.id} --full`,
      };
    }
    console.log(JSON.stringify(out, null, 2));
    break;
  }

  case 'list': {
    const { flags: f } = parseArgs(cmd, rest);
    const { tasks, known, archived } = selectTasks(cmd, f, 'all' in f);
    if ('json' in f) {
      // Read once for the whole listing, not once per task (T-0344).
      const costs = readCosts();
      console.log(
        JSON.stringify({ tasks: tasks.map((t) => listEntry(t, known, costs)), count: tasks.length }, null, 2)
      );
    } else {
      for (const t of tasks) console.log(`${t.id}  ${t.priority}  ${t.status.padEnd(11)}  ${t.title}`);
    }
    warnArchived(f, archived);
    break;
  }

  // `list` narrowed to the tasks that can actually be started now (T-0304). It
  // writes nothing, and the document --json prints is `list --json`'s own: a
  // second task shape for the same tasks would be one more thing to keep in step.
  case 'runnable': {
    const { flags: f } = parseArgs(cmd, rest);
    // Never the archive: it holds closed tasks only, and nothing closed is
    // `ready`. That is also why --all is refused rather than ignored (T-0310).
    const { tasks, known } = selectTasks(cmd, f, false);
    // --status narrows and cannot widen: selectTasks has already applied it, and
    // nothing it leaves is runnable unless it is `ready`. So `runnable --status
    // review` is an empty answer with exit 0, not a refusal - the caller asked a
    // question with no members, which is different from asking a wrong one.
    const runnable = runnableTasks(tasks, known);
    if ('json' in f) {
      const costs = readCosts();
      console.log(
        JSON.stringify(
          { tasks: runnable.map((t) => listEntry(t, known, costs)), count: runnable.length },
          null,
          2
        )
      );
    } else {
      // No status column: every row here is `ready` by construction, and a
      // column that is always the same word is noise in a list meant to be read.
      for (const t of runnable) console.log(`${t.id}  ${t.priority}  ${t.title}`);
    }
    break;
  }

  // How much of a scope is left, in one document a supervisor can act on
  // (T-0304). Writes nothing either.
  case 'summary': {
    const { flags: f } = parseArgs(cmd, rest);
    // BOTH files, always (T-0310). Counting is not planning work, and a scope
    // that is FINISHED is exactly the one `archive` has emptied out of the live
    // file: counted live-only it printed `total: 0, complete: false`, which is
    // byte for byte what a mistyped label prints - so the two cases the
    // `total > 0` rule exists to keep apart produced one document, and the
    // wrong reading was "not finished" about work that was finished.
    const { tasks, known, labelSets } = selectTasks(cmd, f, true);
    // From STATUSES, never from seven literals: a status added to the lifecycle
    // later must not silently vanish from the summary, and the counts must go on
    // summing to `total`. parseBacklog reads an unknown status back as `backlog`,
    // so every task lands in exactly one of these.
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const t of tasks) counts[t.status]++;
    const runnable = runnableTasks(tasks, known);
    const doc = {
      // What was selected, so a stored result says what it was a result of -
      // and enough of it that two different queries cannot store the same answer
      // (T-0310). `labels` IS the query: one inner array per --label occurrence,
      // the names inside it alternatives, the occurrences ANDed. So
      // `--label a --label b` echoes [["a"],["b"]] and `--label a,b` echoes
      // [["a","b"]], where a flat list of names printed both the same way.
      scope: { labels: labelSets, labelQuery: renderLabelQuery(labelSets) },
      total: tasks.length,
      ...counts,
      // A cross-cutting fact, not an eighth status: a task is counted here AND
      // in its own status, which is not double-counting because the status
      // counts alone sum to `total`. The same blockingDependencies() call
      // `runnable` makes, never a second rule - and the lifecycle half beside
      // it, without which the archive coming into scope would start counting
      // FINISHED work as blocked: a closed task keeps its `depends`, and a
      // prerequisite that never closed stays unsatisfied for good (T-0310).
      // Blocked means waiting, and nothing done or cancelled is waiting.
      blocked: tasks.filter(
        (t) => !CLOSED_STATUSES.includes(t.status) && blockingDependencies(t, known).length > 0
      ).length,
      runnable: runnable.map((t) => t.id),
      // Cards that have been through review and come back, counted the way
      // `blocked` above is: cross-cutting, not a status (T-0343).
      //
      // NO THRESHOLD, and do not invent one. "Went back at least once" is
      // `round > 1`, which is definitional rather than a judgement about how much
      // rework is too much — this project has closed six cards on constants that
      // bound one population and were justified by another. A reader who wants
      // the worst offenders has `reworked` to look them up by.
      //
      // Closed tasks are NOT excluded, unlike `blocked`: `blocked` means waiting,
      // and nothing done is waiting, but a card that took three rounds took them
      // whether or not it has since been accepted — and that history is most of
      // what this number is for. reworkRound() already discounts the verdict that
      // CLOSED a card, so a task accepted on its first review is not counted here.
      reworked: tasks.filter((t) => reworkRound(t) > 1).map((t) => t.id),
      // `total > 0` looks like a bug until you have thought about a typo'd label.
      // Set theory says a scope with no unfinished tasks is finished; a
      // supervisor acting on that reads `--label phase4` as "phase 4 is done".
      // This output exists for a machine to act on, so it takes the reading that
      // fails safe: an empty scope is NOT complete, and `total: 0` is printed
      // beside it to say why.
      complete: tasks.length > 0 && tasks.every((t) => CLOSED_STATUSES.includes(t.status)),
    };
    if ('json' in f) {
      console.log(JSON.stringify(doc, null, 2));
    } else {
      const scope = labelSets.length ? `labels ${doc.scope.labelQuery}` : doc.scope.labelQuery;
      console.log(`scope: ${scope}`);
      console.log(`total: ${doc.total}   complete: ${doc.complete ? 'yes' : 'no'}`);
      console.log('  ' + STATUSES.map((s) => `${s} ${doc[s]}`).join('  '));
      console.log(`  blocked ${doc.blocked}   runnable ${doc.runnable.length}${doc.runnable.length ? ': ' + doc.runnable.join(', ') : ''}`);
      // Only when there are any: a scope where nothing was ever sent back reads
      // exactly as it did before this line existed.
      if (doc.reworked.length) {
        console.log(`  reworked ${doc.reworked.length}: ${doc.reworked.join(', ')}`);
      }
    }
    break;
  }

  // The four clients of the board's own actions (T-0319, T-0320, T-0329, T-0333).
  // Everything they do beyond checking how they were CALLED is in runDispatch()
  // above, shared whole: one board lookup, one exit table, one document.
  // AI-assisted acceptance review (T-0350): the card's acceptance criteria read
  // against the worker report on that card, one row per criterion.
  //
  // Four things here are decisions rather than details.
  //
  // **It stores nothing.** The reading is PRINTED and kept nowhere; there is no
  // flag that writes it into the card and there must not be one. Model prose in
  // a description is, six months later, indistinguishable from a measured claim,
  // and this project's whole quality argument is that claims come from
  // measurement. What IS written is one audit line — that a call happened, to
  // which model, about which card — carrying none of the answer.
  //
  // **It answers "does any text address this", never "is this satisfied".** The
  // corpus is unlabelled prose in which a claim and a measurement look identical,
  // and every word printed is chosen so that "no text found" cannot be read as
  // "not done".
  //
  // **It refuses ambiguity rather than picking.** A card with two briefs has two
  // criteria lists, and reading the report against the wrong one produces a page
  // of "NO TEXT FOUND" that looks exactly like a finding.
  //
  // **Unset means absent**, the standard slice A set: with no model configured
  // it refuses, makes no call, writes no audit line, and leaves the board as it
  // found it.
  case 'acceptance-review': {
    const { flags: f, positional } = parseArgs(cmd, rest);
    const wantJson = 'json' in f;
    const id = positional[0];
    if (!id) dieUsage(cmd, 'acceptance-review needs the task whose report is being read');
    // A malformed id is a wrong CALL and exits 1 before anything is looked up,
    // the same way the dispatch commands treat one.
    if (!TASK_ID_RE.test(id)) dieUsage(cmd, `"${id}" is not a task id (expected T-NNNN)`);

    const review = require('../server/acceptance-review.js');
    const model = require('../server/model.js');

    // Both files. A CLOSED card is exactly the kind worth re-reading, and after
    // an `archive` run most ids live in the archive.
    const task =
      readTasks().find((x) => x.id === id) ||
      readArchivedTasks(BACKLOG).find((x) => x.id === id) ||
      die(`task ${id} not found (looked in ${rel(BACKLOG)} and ${rel(ARCHIVE)})`);

    const briefId = f.brief || (task.briefs.length === 1 ? task.briefs[0] : '');
    if (!briefId)
      die(
        task.briefs.length === 0
          ? `${id} links no brief, so it has no acceptance criteria to be read against`
          : `${id} links ${task.briefs.length} briefs (${task.briefs.join(', ')}), each with its own ` +
              `criteria; say which one with --brief ${task.briefs[0]}`
      );
    if (!task.briefs.includes(briefId))
      die(`${id} does not link ${briefId} (it links: ${task.briefs.join(', ') || 'nothing'})`);
    const briefFile =
      findBriefFile(BRIEF_DIR, briefId) || die(`brief ${briefId} has no file in ${rel(BRIEF_DIR)}`);

    const criteria = review.extractCriteria(fs.readFileSync(briefFile, 'utf8'));
    if (criteria.length === 0)
      die(
        `${rel(briefFile)} lists no acceptance criteria: no "- [ ]" line under an ` +
          '"Acceptance criteria" / "Критерии приёмки" heading'
      );
    const report = review.extractReport(task.description);
    if (!report)
      die(`${id} has no "### Worker report" section, so there is nothing to read the criteria against`);

    const settings = model.readModelSettings();
    for (const w of settings.warnings) console.error('WARNING: ' + w);
    if (!settings.configured) {
      const error =
        `no model is configured (${settings.reason}), so this command has nothing to ask. ` +
        `Set ${model.URL_ENV} to an OpenAI-compatible base URL and ${model.MODEL_ENV} to a model it serves.`;
      dispatchEnd(
        {
          ok: false,
          marking: review.MARKING,
          operation: review.OPERATION,
          card: id,
          brief: briefId,
          reason: model.NOT_CONFIGURED,
          exit: 5,
          error,
        },
        error,
        wantJson
      );
      break;
    }

    const result = await review.reviewAcceptance({
      client: model.createModelClient(settings),
      criteria,
      report,
      card: id,
      brief: briefId,
    });

    // The audit line goes down on BOTH outcomes and before the answer is
    // printed: a call that failed is still a call that happened, and a run whose
    // stdout goes into something that dies still leaves the record.
    if (!review.appendAudit(ROOT, review.auditRecord(result, today())))
      console.error(`WARNING: could not write the audit line to ${rel(review.auditPath(ROOT))}`);

    // Under --json exactly one document reaches stdout, whichever way it went.
    // Otherwise a failure is stderr's, like every other refusal here — but it is
    // still rendered, marking and all, because a failure printed without the
    // marking is a place where the boundary goes unstated.
    if (wantJson) console.log(JSON.stringify(review.renderJson(result), null, 2));
    else if (result.ok) console.log(review.renderText(result));
    else console.error(review.renderText(result));
    // process.exitCode and not process.exit(), for runDispatch's reason: a socket
    // has just closed, and exiting on top of that teardown aborted node on
    // Windows. Nothing holds the loop open, so the process leaves with this.
    process.exitCode = result.ok ? 0 : 11;
    break;
  }

  case 'start':
  case 'review-start':
  case 'rework':
  case 'resume': {
    const { flags: f, positional } = parseArgs(cmd, rest);
    const [id] = positional;
    if (!id) dieUsage(cmd, `${cmd} needs the task to ${DISPATCH_VERB[cmd]}`);
    // Refused here rather than by the board's route regex: a malformed id is a
    // wrong CALL, and those exit 1 without a board being looked for at all.
    if (!TASK_ID_RE.test(id)) dieUsage(cmd, `"${id}" is not a task id (expected T-NNNN)`);
    await runDispatch(cmd, id, 'json' in f);
    break;
  }

  // The per-criterion review record (T-0384). Reading it is the whole of what
  // makes an ABSENCE visible — `done` is deliberately not gated on a complete
  // record, so a card accepted with no rows has to SAY that rather than merely
  // fail to say the opposite.
  case 'review-record': {
    const { flags: f, positional } = parseArgs(cmd, rest);
    const id = positional[0];
    if (!id) dieUsage(cmd, 'review-record needs the task whose record is read or written');
    if (!TASK_ID_RE.test(id)) dieUsage(cmd, `${quote(id)} is not a task id (expected T-NNNN)`);
    const wantJson = 'json' in f;

    // Which of the two things this call is. ANY write flag makes it a write, so
    // a half-typed one — `--criterion 3` with no verdict — is refused as the
    // write it was meant to be, instead of quietly printing the record and
    // exiting 0 as though a row had gone in.
    const writing = ['criterion', 'verdict', 'reasoning', 'evidence', 'new'].some((flag) => flag in f);

    // The one reader of a brief's criteria this project has (T-0350). Required
    // rather than reimplemented: a second definition of "what a criterion is"
    // would make the hash below address a different thing than the AI operation
    // reads, and the two would drift without either of them being wrong.
    // Nothing of the model layer is reached by this — extractCriteria is a pure
    // function over the text of a file.
    const { extractCriteria } = require('../server/acceptance-review.js');

    // Both files on the read: a CLOSED card is exactly the one worth asking
    // this about, since "what was this accepted on?" is a question asked after
    // the fact. The write stays live-only, like every other write here.
    const task = writing
      ? null
      : readTasks().find((x) => x.id === id) ||
        readArchivedTasks(BACKLOG).find((x) => x.id === id) ||
        die(`task ${id} not found (looked in ${rel(BACKLOG)} and ${rel(ARCHIVE)})`);

    if (!writing) {
      const records = parseReviewRecords(task.description);
      const rows = records.reduce((n, r) => n + r.rows.length, 0);
      const unreadable = records.reduce((n, r) => n + r.unreadable, 0);
      const briefIds = f.brief ? [f.brief] : task.briefs;
      const briefs = briefIds.map((briefId) => {
        const file = findBriefFile(BRIEF_DIR, briefId);
        if (!file) return { brief: briefId, unreadable: `no file in ${rel(BRIEF_DIR)}` };
        const criteria = extractCriteria(fs.readFileSync(file, 'utf8'));
        // Zero criteria is NOT "everything is covered". Reporting 0/0 on a brief
        // whose criteria this version cannot find would read as a clean card,
        // which is the one wrong answer a machine consumer cannot detect.
        if (criteria.length === 0)
          return { brief: briefId, unreadable: `${rel(file)} lists no acceptance criteria` };
        return reviewCoverage(records, criteria, briefId);
      });
      // Rows written against a brief this card does not link any more. Counted
      // rather than dropped, for `unreadable`'s reason.
      const linked = new Set(briefIds);
      const foreign = records
        .flatMap((r) => r.rows)
        .filter((row) => !linked.has(row.brief))
        .map((row) => row.brief || '(no brief)');

      if (wantJson) {
        console.log(
          JSON.stringify({ card: id, records: records.length, rows, unreadable, briefs, foreign }, null, 2)
        );
        break;
      }
      const out = [];
      out.push(
        records.length === 0
          ? `${id} has NO review record`
          : `${id}: ${records.length} review record${records.length === 1 ? '' : 's'}, ${rows} row${rows === 1 ? '' : 's'}` +
              (unreadable ? `, ${unreadable} block${unreadable === 1 ? '' : 's'} this version cannot read` : '')
      );
      if (briefIds.length === 0) out.push('  this card links no brief, so there are no criteria to review against');
      for (const b of briefs) {
        if (b.unreadable) {
          out.push(`  ${b.brief}: ${b.unreadable}`);
          continue;
        }
        out.push(
          `  ${b.brief}: ${b.criteria} criteria — ${b.covered} reviewed, ${b.stale.length} stale, ` +
            `${b.uncovered.length} not reviewed` +
            (b.unevidenced.length ? `, ${b.unevidenced.length} reviewed with NO evidence` : '') +
            (b.unattached ? `, ${b.unattached} row(s) attached to no criterion it still has` : '')
        );
        for (const item of b.items) {
          if (item.state === 'uncovered') {
            out.push(`    ${item.criterion}. not reviewed`);
          } else if (item.state === 'stale') {
            out.push(
              `    ${item.criterion}. STALE — ${item.rows} row(s) exist, and the criterion's text changed after ` +
                'they were written; none of them is a verdict about the text as it now stands'
            );
          } else {
            const evidence = item.evidence.length
              ? item.evidence.map((e) => `${e.type} ${e.class}`).join(', ')
              : 'NO EVIDENCE';
            out.push(
              `    ${item.criterion}. ${item.verdict} (${evidence}) — record ${item.record}` +
                (item.stale ? `, plus ${item.stale} superseded row(s) against older text` : '')
            );
          }
        }
      }
      for (const brief of new Set(foreign)) {
        out.push(`  rows written against ${brief}, which this card does not link`);
      }
      console.log(out.join('\n'));
      break;
    }

    const criterionArg = (f.criterion || '').trim();
    if (!criterionArg) dieUsage(cmd, '--criterion is required to write a row, e.g. --criterion 3');
    if (!/^\d+$/.test(criterionArg))
      dieUsage(cmd, `--criterion takes the criterion's number in the brief, not ${quote(f.criterion)}`);
    const criterion = Number(criterionArg);
    if (criterion < 1) dieUsage(cmd, 'the acceptance criteria of a brief are numbered from 1');
    const verdict = (f.verdict || '').trim();
    if (!verdict) dieUsage(cmd, `--verdict is required to write a row, one of: ${REVIEW_VERDICTS.join(', ')}`);
    if (!REVIEW_VERDICTS.includes(verdict))
      dieUsage(cmd, `--verdict must be one of ${REVIEW_VERDICTS.join(', ')}, not ${quote(verdict)}`);
    // Required, and this is the one refusal in the command that is about the
    // point of the card rather than about a shape: a row with no reasoning is
    // the paragraph this record exists to replace.
    if (f.reasoning === undefined)
      dieUsage(cmd, '--reasoning is required: a verdict with no reasoning is the paragraph this record replaces');
    const reasoning = (f.reasoning === '-' ? readStdinValue(cmd, '--reasoning') : f.reasoning).trim();
    if (!reasoning) dieUsage(cmd, 'nothing to record: the reasoning is empty');
    // Zero references is allowed and is RECORDED as such — that is the fail-closed
    // half of this card. A decision reached with no evidence must be
    // distinguishable from one reached with evidence, which needs it written
    // down, not refused.
    const evidence = (f.evidence || []).map(evidenceRef);

    let written = null;
    withUpdate((tasks) => {
      const t = tasks.find((x) => x.id === id);
      if (!t) failMissing(id);
      const briefId = f.brief || (t.briefs.length === 1 ? t.briefs[0] : '');
      if (!briefId)
        fail(
          t.briefs.length === 0
            ? `${id} links no brief, so it has no acceptance criteria a row could attach to`
            : `${id} links ${t.briefs.length} briefs (${t.briefs.join(', ')}), each with its own criteria; ` +
                `say which one with --brief ${t.briefs[0]}`
        );
      if (!t.briefs.includes(briefId))
        fail(`${id} does not link ${briefId} (it links: ${t.briefs.join(', ') || 'nothing'})`);
      const file = findBriefFile(BRIEF_DIR, briefId) || fail(`brief ${briefId} has no file in ${rel(BRIEF_DIR)}`);
      const criteria = extractCriteria(fs.readFileSync(file, 'utf8'));
      if (criteria.length === 0)
        fail(
          `${rel(file)} lists no acceptance criteria: no "- [ ]" line under an ` +
            '"Acceptance criteria" / "Критерии приёмки" heading'
        );
      if (criterion > criteria.length)
        fail(`${briefId} lists ${criteria.length} acceptance criteria; there is no criterion ${criterion}`);
      const last = lastReviewRecordNumber(t.description);
      const row = buildReviewRow({
        brief: briefId,
        criterion,
        // Computed from the brief, never typed. A hash a person could mistype
        // would make an edit to the brief visible at random, which is worse than
        // not making it visible at all.
        hash: criterionHash(criteria[criterion - 1]),
        verdict,
        reasoning,
        evidence,
        reviewed: today(),
      });
      // A second review round opens a record of its own, and it does so because
      // it was ASKED to: the number is never inferred from the rework count, so
      // nothing about a card's history can silently move a row into a different
      // record than the reviewer meant.
      const number = 'new' in f ? last + 1 : last || 1;
      t.description = appendReviewRow(t.description, number, row);
      written = { number, row };
    });

    require('../server/insights.js').observeTaskFact(ROOT, 'review_criterion_recorded', id, {
      reviewRecord: written.number,
      criterion,
      verdict,
      evidenceReferences: written.row.evidence.length,
    });

    if (wantJson) {
      console.log(
        JSON.stringify(
          {
            card: id,
            record: written.number,
            ...written.row,
            // Derived from the type, here as everywhere: the write never took a
            // class and this line does not invent a way to.
            evidence: written.row.evidence.map((e) => ({ ...e, class: EVIDENCE_CLASSES[e.type] })),
          },
          null,
          2
        )
      );
      break;
    }
    console.log(
      `${id} += ### Review record ${written.number} · ${written.row.brief} criterion ${criterion}: ${verdict}` +
        (evidence.length
          ? ` (${evidence.map((e) => `${e.type} ${EVIDENCE_CLASSES[e.type]}`).join(', ')})`
          : ' — NO EVIDENCE')
    );
    break;
  }

  case 'decision-record': {
    const { flags: f } = parseArgs(cmd, rest);
    const wantJson = 'json' in f;

    // Which of the two things this call is. ANY of the four fields a record
    // carries makes it a write, so a half-typed one — `--type approve` naming
    // nobody — is refused as the write it was meant to be, instead of quietly
    // printing a listing and exiting 0 as though a decision had gone in.
    const writing = ['actor', 'type', 'reason', 'context'].some((flag) => flag in f);

    let subject = null;
    if ('subject' in f) {
      try {
        subject = parseSubject(f.subject);
      } catch (e) {
        dieUsage(cmd, e.message);
      }
    }

    if (!writing) {
      const { file, decisions, unreadable } = readDecisions(BACKLOG);
      const rows = subject
        ? decisions.filter((d) => d.subject && d.subject.kind === subject.kind && d.subject.id === subject.id)
        : decisions;
      if (wantJson) {
        console.log(
          JSON.stringify(
            {
              file: rel(file),
              subject,
              // `raw` goes out with each one on purpose: `foreign` names the
              // keys a newer version wrote and this one cannot read, and `raw`
              // is where their VALUES still are — the half a
              // forward-compatibility promise is worthless without.
              decisions: rows,
              unreadable,
            },
            null,
            2
          )
        );
        break;
      }
      const out = [];
      out.push(
        rows.length === 0
          ? `no decision is recorded${subject ? ` about ${subject.kind} ${subject.id}` : ''} in ${rel(file)}`
          : `${rel(file)}: ${rows.length} decision${rows.length === 1 ? '' : 's'}` +
              (subject ? ` about ${subject.kind} ${subject.id}` : '') +
              (unreadable ? `, ${unreadable} block${unreadable === 1 ? '' : 's'} this version cannot read` : '')
      );
      // Every value here came out of a file and is on its way to a terminal, so
      // it goes through the one sanitiser this project has for that (T-0436).
      // A `type` outside the three reads as null and is printed as what it is —
      // not a decision type — rather than as itself.
      for (const d of rows) {
        out.push(
          `  ${d.recorded ? termSafe(d.recorded) : '(no timestamp)'}  ` +
            `${d.type || 'NOT A DECISION TYPE'}  ` +
            `${d.subject ? `${d.subject.kind} ${termSafe(d.subject.id)}` : '(no subject)'}  ` +
            `by ${d.actor ? termSafe(d.actor) : 'NOBODY — the record names no actor'}` +
            (d.reason ? `\n      reason: ${termSafe(d.reason)}` : '') +
            (d.context ? `\n      context: ${termSafe(d.context)}` : '') +
            (d.foreign.length ? `\n      fields this version does not know: ${d.foreign.map(termSafe).join(', ')}` : '')
        );
      }
      console.log(out.join('\n'));
      break;
    }

    if (!subject)
      dieUsage(cmd, `--subject is required to record a decision, as <${SUBJECT_KINDS.join('|')}>:<id>`);
    // The fields are validated — actor first, per buildDecisionRecord()'s own
    // order — before the subject is checked against this board's own tasks
    // below. An unnamed actor is the refusal this whole card exists for, and it
    // must not be preempted by a complaint about a subject or a type that also
    // happens to be wrong: a message about a missing task would send the reader
    // off to fix the wrong thing and leave the anonymity. This call writes
    // nothing — appendDecision() re-validates and writes the same fields once
    // the subject is known to exist.
    try {
      buildDecisionRecord({ actor: f.actor, subject, type: f.type, reason: f.reason, context: f.context });
    } catch (e) {
      if (e.reason === 'invalid-decision') dieUsage(cmd, e.message);
      die(e.message);
    }
    // A task id is this board's own namespace, so a decision about a task it does
    // not have is a typo rather than a record, and it is refused before anything
    // is written. Both files, because a closed card is exactly the one a person
    // decides about after the fact. An ITEM id is deliberately NOT checked: it is
    // producer-assigned and opaque here, and turning the board's vocabulary into
    // a gate on the producer's is what the item contract already refuses to do.
    if (subject.kind === 'task') {
      if (!TASK_ID_RE.test(subject.id))
        dieUsage(cmd, `${quote(subject.id)} is not a task id (expected T-NNNN)`);
      const known =
        readTasks().some((x) => x.id === subject.id) ||
        readArchivedTasks(BACKLOG).some((x) => x.id === subject.id);
      if (!known) die(`task ${subject.id} not found (looked in ${rel(BACKLOG)} and ${rel(ARCHIVE)})`);
    }

    // Nothing above this line and nothing below it touches doc/backlog.md: this
    // command reads the backlog and writes only the decision store, so recording
    // a decision cannot move a status and is not a second route by which one
    // could move (TRACK-B.md §6, "no second lifecycle authority").
    let written;
    try {
      written = appendDecision(BACKLOG, {
        actor: f.actor,
        subject,
        type: f.type,
        reason: f.reason,
        context: f.context,
      });
    } catch (e) {
      // Everything the builder refuses is about the CALL, so the usage line goes
      // with it. A lock it could not get is about the state of the repository and
      // prints the reason alone, as every other refusal of that kind does.
      if (e.reason === 'invalid-decision') dieUsage(cmd, e.message);
      die(e.message);
    }

    if (wantJson) {
      console.log(JSON.stringify({ file: rel(written.file), decision: written.record }, null, 2));
      break;
    }
    console.log(
      `${rel(written.file)} += ${written.record.type} of ${written.record.subject.kind} ` +
        `${written.record.subject.id} by ${written.record.actor}`
    );
    break;
  }

  case 'archive': {
    const { flags: f } = parseArgs(cmd, rest);
    const dryRun = 'dry-run' in f;
    let result;
    try {
      result = archiveClosedTasks(BACKLOG, { dryRun });
    } catch (e) {
      die(e.message);
    }
    if (result.moved.length === 0) {
      console.log('nothing to archive: no done/cancelled tasks in ' + rel(BACKLOG));
      break;
    }
    const kb = (n) => (n / 1024).toFixed(1) + ' KB';
    console.log(
      `${dryRun ? 'would move' : 'moved'} ${result.moved.length} closed tasks -> ${rel(result.file)}`
    );
    if (result.moved.length <= 20) console.log('  ' + result.moved.join(', '));
    console.log(
      `${rel(BACKLOG)}: ${kb(result.bytesBefore)} -> ${kb(result.bytesAfter)}, ${result.kept} tasks left`
    );
    // Only a run that moved something: a dry run leaves every board reading the
    // same file it read before, so there is nothing to warn about yet.
    if (!dryRun) warnOpenBoard();
    break;
  }

  case 'board': {
    parseArgs(cmd, rest);
    // Where the board is (T-0196) - a question with no answer before this: the
    // port comes from a scan, from PORT, or from the kernel with PORT=auto.
    // Since T-0326 the reading AND the rendering are boardStatusReport(), which
    // `briefboard status` prints too: two commands rendering one registry from
    // two code paths drift apart silently (T-0171, runGit).
    const { lines, warnings } = boardStatus().boardStatusReport(ROOT);
    for (const warning of warnings) console.error(warning);
    for (const line of lines) console.log(line);
    break;
  }

  case 'sessions': {
    parseArgs(cmd, rest);
    // The parsing and the "is it still running" check live in server/sessions.js,
    // the same code the board itself runs — a second reading of that file here
    // would be a second opinion about who is working on what (T-0103).
    const { readSessionRegistry } = require('../server/sessions.js');
    const { sessions, error, file } = readSessionRegistry(ROOT);
    if (error) console.error(`WARNING: session registry: ${error}`);
    if (sessions.length === 0) {
      // No registry means no session has ever run here — an answer, not a failure.
      console.log(`no agent sessions (${file})`);
      break;
    }
    for (const s of sessions) {
      const started = localStamp(new Date(s.startedAt));
      // How long the run took, which both ends of it were already recorded for
      // and nothing computed (T-0344). PER SESSION here and totalled on the card:
      // this view lists runs one per line, so it is the one place a single run's
      // own figure is the answer to the question being asked.
      //
      // A session still going is measured up to now and says so with `+`, the
      // same way the card's block marks a total that is only a total so far. It
      // is a measurement and not a budget: nothing here warns, and no duration
      // is too long.
      const spent = `${sessionDuration(s)}${s.endedAt ? '' : '+'}`;
      console.log(
        `${s.id}  ${termSafe(s.status).padEnd(11)}  ${termSafe(s.kind).padEnd(8)}  ${started}  ${spent.padStart(8)}  ${termSafe(s.logPath)}`
      );
    }
    break;
  }

  // The one command in this file whose author is a PERSON and not the code
  // (T-0406). A record whose board pid is alive in somebody else's hands and
  // whose identity token cannot say whose pins its task out of every dispatch
  // for ever: `runningElsewhere()` answers "running", `stopSession()` finds no
  // child and no record of its own, and every start refuses `already-running`.
  // T-0386's rule — only a token that DISAGREES ends a record by itself — is not
  // weakened here and must not be: what this adds is a different author, not a
  // smarter guess. Someone who can see that no agent is running says so once,
  // explicitly, and takes the responsibility the code declines to take.
  case 'release-session': {
    const { flags: f, positional } = parseArgs(cmd, rest);
    const id = positional[0];
    if (!id) dieUsage(cmd, 'release-session needs the task whose session record is released');
    if (!TASK_ID_RE.test(id)) dieUsage(cmd, `${quote(id)} is not a task id (expected T-NNNN)`);
    const wantJson = 'json' in f;
    // The decision, the token and the write all happen inside the registry lock
    // in server/sessions.js — never half of it here (T-0385, T-0411). --confirm
    // is the only difference between the two calls, so what a person is shown is
    // produced by the code that will act.
    const { releaseSessionRecord } = require('../server/sessions.js');
    const res = releaseSessionRecord(ROOT, id, { dryRun: !('confirm' in f) });
    const doc = { ok: false, command: cmd, id, registry: rel(res.file), released: false };
    if (res.subject) Object.assign(doc, { subject: res.subject });

    if (res.reason === 'released') {
      Object.assign(doc, { ok: true, reason: 'released', released: true, exit: 0 });
      releaseEnd(
        doc,
        [
          `${id} released: the record of board pid ${res.subject.board} is now interrupted ` +
            `(${rel(res.file)}). Nothing was deleted — \`node tools/task.mjs sessions\` still shows the run.`,
          ...releaseLines(res.subject),
        ],
        wantJson
      );
      break;
    }
    if (res.reason === 'would-release') {
      // ok:false deliberately. The call did what it was told and the RECORD was
      // not released, which is the only thing a caller of this command is
      // asking about.
      doc.reason = 'not-confirmed';
      doc.exit = RELEASE_EXITS['not-confirmed'];
      doc.hint = `if you can see that no agent is running for ${id}: node tools/task.mjs release-session ${id} --confirm`;
      releaseEnd(
        doc,
        [
          `${id} is pinned by a session record no code may end by itself, and NOTHING was written. ` +
            'Read what it claims, then confirm it:',
          ...releaseLines(res.subject),
        ],
        wantJson
      );
      break;
    }
    if (res.reason === 'board-alive') {
      doc.reason = 'board-alive';
      doc.exit = RELEASE_EXITS['board-alive'];
      doc.hint = `stop the session from board pid ${res.subject.board}, which is the board that owns it.`;
      releaseEnd(
        doc,
        [
          `${id} is running on board pid ${res.subject.board}: its identity token AGREES, so that ` +
            'board is the process holding the pid and the session is live. This is not the tool for ' +
            'it, and nothing was written.',
          ...releaseLines(res.subject),
        ],
        wantJson
      );
      break;
    }
    if (res.reason === 'no-record') {
      doc.reason = 'no-record';
      doc.exit = RELEASE_EXITS['no-record'];
      doc.seen = res.seen;
      // "It has already ended" and "no session ever ran here" are different
      // answers to the person who came to unpin a task, and both are "nothing to
      // release".
      const past = res.seen.length
        ? `${res.seen.length} record${res.seen.length === 1 ? '' : 's'} for it (${res.seen.join(', ')}), ` +
          'none of them pinning it'
        : 'no record of it at all';
      releaseEnd(
        doc,
        [`${id} is pinned by no session record: ${rel(res.file)} holds ${past}. Nothing was released.`],
        wantJson
      );
      break;
    }
    doc.reason = res.reason;
    doc.exit = RELEASE_EXITS[res.reason] ?? RELEASE_EXITS['write-failed'];
    doc.error = res.error || '';
    releaseEnd(doc, [`${rel(res.file)}: ${res.error} — nothing was written.`], wantJson);
    break;
  }

  case 'validate': {
    parseArgs(cmd, rest);
    const { validateBacklog } = require('../server/validate.js');
    const text = fs.existsSync(BACKLOG) ? fs.readFileSync(BACKLOG, 'utf8') : '';
    const archiveText = fs.existsSync(ARCHIVE) ? fs.readFileSync(ARCHIVE, 'utf8') : '';
    const errors = validateBacklog(text, BRIEF_DIR, archiveText);
    if (errors.length === 0) {
      console.log('OK');
      process.exit(0);
    }
    for (const e of errors) console.error(e);
    process.exit(1);
    break;
  }

  default: {
    // No command at all is someone asking what there is: an answer, on stdout,
    // exit 0. A command that does not exist is a call that did nothing, and it
    // used to be told apart from a call that worked by neither the exit code nor
    // a single word — `task.mjs stauts T-0007 review` printed this same list and
    // exited 0, which in a script reads as the status having been set (T-0220).
    // Derived from SPECS, not written out a second time beside it. A subcommand
    // cannot be dispatched without a spec — every case block goes through
    // parseArgs(name), which reads SPECS[name] — so the keys ARE the set of
    // commands, and a line built from them cannot omit one. It was a literal
    // string until T-0307, guarded by a test that compared it to a second
    // hand-written list: two lists that go stale together leave the guard green,
    // which is the accident T-0179 and T-0215 already were.
    const help = `commands: ${Object.keys(SPECS).join(' | ')}  (see the file header)`;
    // `help` and its flag spellings are the same question as no command at all,
    // and refusing the one word every CLI answers would be a refusal of the kind
    // this task exists to remove. It is deliberately not in the list it prints:
    // it is a way of asking, not a subcommand — it writes nothing, appears in no
    // workflow, and the list is its own documentation.
    if (cmd === undefined || cmd === 'help' || cmd === '--help' || cmd === '-h') {
      console.log(help);
      break;
    }
    console.error(`ERROR: unknown command ${quote(cmd)}`);
    console.error(help);
    process.exit(1);
  }
}
