'use strict';

/**
 * One reading of "which boards are running for this project", and one rendering
 * of it, for the two commands that print one: `briefboard status` (the installed
 * CLI) and `node tools/task.mjs board` (the project's own). T-0326.
 *
 * It lives here rather than in either caller because both of them are clients of
 * server/trace.js and server/sessions.js already, and because two commands
 * rendering the same registry from two code paths is drift with a schedule — the
 * same argument describeBoard() below was extracted under (T-0196).
 *
 * Nothing here judges liveness itself: `alive` comes from readBoardTraces(),
 * which checks the pid and never the presence of the file. Do not add a second
 * staleness rule beside it.
 */

const path = require('path');
const {
  readBoardTraces,
  readAllBoardTraces,
  sweepBoardTraces,
  termSafe,
  TRACE_SINCE,
} = require('./trace');
const { readSessionRegistry } = require('./sessions');
const { localStamp } = require('./parser');

/**
 * Every outcome any command that acts on a board can have, mapped ONCE to the
 * exit code a shell reads, so `$?` and the documents can never say different
 * things. 0 is success; 1 stays what it is everywhere - a usage or argument
 * error, refused before a board is even looked for.
 *
 * This is the ONE place a number is allocated. New reasons get new numbers;
 * existing meanings keep theirs, whichever command raises them (T-0319, T-0326).
 * The first four are the CLI side's own (it is the side that knows where boards
 * are); `not-configured` is read from the board's meta before posting; the rest
 * are a server answer, translated.
 */
const BOARD_EXITS = {
  'no-board': 2,
  'board-unreachable': 3,
  'ambiguous-board': 4,
  'not-configured': 5,
  'no-task': 6,
  'bad-status': 7,
  blocked: 8,
  'already-running': 9,
  'session-failed': 10,
  'board-error': 11,
  // Made by `rework` and `resume` - the two dispatches onto a task past `ready`
  // (T-0329, T-0333) - and worth a code rather than the generic `bad-status`: the
  // branch carrying the work is gone, and that is fixed by finding the branch,
  // not by retrying anything.
  'no-branch': 12,
  // `serve --detach` started a board process and it never answered on its port
  // (T-0326). Distinct from `board-unreachable`, which is about a board somebody
  // else started.
  'detach-failed': 13,
  // `stop` got its 200 from POST /api/shutdown and the process was still there
  // when the wait ran out. It is not escalated to a kill: on Windows a hard kill
  // ends the launcher and leaves the worker running (server/sessions.js).
  'board-not-gone': 14,
};

// Path as the reader would type it: the absolute one is noise in a line whose
// point is "there is a second file".
const relTo = (root, p) => path.relative(root, p).split(path.sep).join('/');

/**
 * The same, for a path that may not be under `root` at all. Since T-0375 the
 * registry is briefboard's own directory, so most entries are outside the
 * project and `path.relative` would render them as a climb through `../..` that
 * nobody can read, let alone type. Relative when it really is inside, absolute
 * otherwise.
 */
function displayPath(root, p) {
  const rel = relTo(root, p);
  return rel.startsWith('../') || rel === '..' || path.isAbsolute(rel) ? p : rel;
}

/**
 * Every board this project can be seen to have, by both witnesses.
 *
 * Since T-0186 a board writes .briefboard/boards/<pid>.json while it runs, so
 * this is a direct answer — and the file is never taken at face value: a board
 * killed hard leaves it behind, so a trace counts only when its pid is alive.
 *
 * The session registry stays as the second witness for the one board a trace
 * cannot cover: one started by a briefboard older than TRACE_SINCE, which wrote
 * none. A record that survives reconciliation as `running` proves the board
 * process that started it is alive (server/sessions.js).
 */
function openBoards(root) {
  const { dir, legacyDir, boards } = readBoardTraces(root);
  const traced = boards.filter((b) => b.alive);
  const { sessions, file: registry, error: registryError } = readSessionRegistry(root);
  const untraced = [];
  for (const s of sessions) {
    if (s.status !== 'running' || !Number.isInteger(s.board)) continue;
    if (traced.some((b) => b.pid === s.board) || untraced.includes(s.board)) continue;
    untraced.push(s.board);
  }
  return { traced, untraced, dir, legacyDir, registry, registryError, since: TRACE_SINCE };
}

/**
 * Every board on this machine, whichever project it serves — the reading no
 * project-scoped one can do, and the reason the registry moved out of the
 * project (T-0375). A board whose directory has been removed is here and is
 * nowhere else.
 *
 * There is no second witness in this reading, and there cannot be one: a session
 * registry belongs to a project, so the board that left no trace of its own is
 * findable only by asking inside the project it serves. Said in the report
 * rather than left as a silence.
 */
function openAllBoards() {
  const { dir, boards } = readAllBoardTraces();
  return { traced: boards.filter((b) => b.alive), untraced: [], dir, since: TRACE_SINCE, allProjects: true };
}

// One sentence about a live board for every place that prints one - the archive
// warning, `board`, `status`. They differ in framing, not in what they know, and
// a second wording drifts from the first the way a second implementation does.
function describeBoard(board, { subject = 'this project' } = {}) {
  // Three states, not two: an entry may carry no address at all, and it may carry
  // one that is not a host and so may never be dialled (T-0397). The reason is
  // named; the value that earned it is not printed, because it is the untrusted
  // string (server/trace.js).
  // Every field of the entry printed below is escaped on its way out
  // (server/trace.js, T-0436): `version`, `project` through `subject`, and the
  // startedAt fallback, which prints the field itself when it is not a date.
  // `host` is NOT, and that is what checking rather than wrapping everything
  // buys: judgeHost() refuses anything that is not the shape of a host before
  // any reader sees it, so what is left here is letters, digits, dots, hyphens,
  // colons and brackets.
  const where = board.hostError
    ? ` at an address that cannot be used: ${board.hostError}`
    : board.port
      ? ` on ${board.host}:${board.port}`
      : ' at an address its trace does not record';
  const version = board.version ? `, briefboard ${termSafe(board.version)}` : '';
  const started = new Date(board.startedAt);
  const when = board.startedAt
    ? `, started ${Number.isNaN(started.getTime()) ? termSafe(board.startedAt) : localStamp(started)}`
    : '';
  return `a board is running for ${termSafe(subject)}: pid ${board.pid}${where}${version}${when}`;
}

// What a machine-wide listing calls the project a board serves. An entry that
// names none is unreadable or was written by something that is not a board; it
// is still listed, because a live pid in this registry is a fact whatever the
// rest of the file says.
const subjectOf = (board) => board.project || 'a project its entry does not name';

// The two states of an entry's project that make its board an orphan, in the
// words the listing uses. `present` is not here, and neither is `null`: a board
// whose entry names no project has no directory to have lost.
const ORPHAN_STATES = {
  missing: 'its project directory is gone',
  'not-a-project': 'its project directory no longer holds a backlog',
};

// The address to dial, from the address the board bound. A board that bound every
// interface holds the loopback addresses itself since T-0133, so loopback is both
// reachable and what the board's own Host check accepts under a loopback bind.
//
// `null` rather than a wrong URL when there is no address to build one from: an
// entry with no port, and one whose host judgeHost() refused (T-0397). Half the
// registry a project-scoped reading merges comes from inside the project, so
// that host is a string a repository may have chosen, and `http://${host}:${port}`
// is where a `/` or an `@` in it stops being text and becomes an authority.
function boardOrigin(board) {
  if (board.hostError || !board.port) return null;
  const raw = board.host;
  let host;
  if (!raw || raw === '0.0.0.0') host = '127.0.0.1';
  else if (raw === '::' || raw === '::0') host = '[::1]';
  // An entry that already carries the bracketed form keeps it: bracketing it
  // again gives `[[::1]]`, which is not an address anything can dial.
  else if (raw.startsWith('[')) host = raw;
  else host = raw.includes(':') ? `[${raw}]` : raw;
  return `http://${host}:${board.port}`;
}

/**
 * The one board to act on, or which of the three refusals applies — the decision
 * `start`, `review-start` and `stop` all have to make, made once. It returns the
 * facts and no wording: each caller says it in its own words, because a dispatch
 * that will not guess and a stop that will not guess are different sentences
 * about the same reading.
 *
 * `pid` narrows to a single traced board, which is how `stop` is told which of
 * two it means. `allProjects` widens the reading to every board on the machine
 * (T-0375) — the only way to reach a board whose project directory has been
 * removed, and never the default: a pid that names a board of a project you are
 * not in is refused with that project named, rather than acted on silently.
 */
function chooseBoard(root, { pid = null, allProjects = false } = {}) {
  const context = allProjects ? openAllBoards() : openBoards(root);
  let { traced, untraced } = context;
  if (pid !== null) {
    traced = traced.filter((b) => b.pid === pid);
    untraced = untraced.filter((p) => p === pid);
  }
  const found = traced.length + untraced.length;
  const selection = { ...context, traced, untraced, found, wantPid: pid };
  if (found === 0) return { ...selection, reason: 'no-board' };
  if (found > 1) return { ...selection, reason: 'ambiguous-board' };
  const [board] = traced;
  const url = board ? boardOrigin(board) : null;
  // A board seen only through a session it started, one whose trace carries no
  // port, and one whose trace carries a host nothing may dial (T-0397) are all
  // running and cannot be posted to — the third refusal, not the first.
  if (!url) {
    return { ...selection, reason: 'board-unreachable', board: board || null, pid: board ? board.pid : untraced[0] };
  }
  return { ...selection, board, pid: board.pid, url };
}

/**
 * What both entry points print, as lines rather than as console calls, so a test
 * can compare the two commands' output instead of asserting in a sentence that
 * they agree.
 *
 * The sweep is here and not in openBoards(): the two informational commands are
 * the readers that meet a stale trace, and leaving it lying about is what lets a
 * pid the OS later hands to a stranger be announced as a board (T-0186). The
 * callers that only warn in passing — the archive warning, a dispatch — do not
 * write, so they go through openBoards() directly.
 */
function boardStatusReport(root, { sweep = true } = {}) {
  const removed = sweep ? sweepBoardTraces(root) : [];
  const { traced, untraced, dir, registry, registryError, since } = openBoards(root);
  const rel = (p) => displayPath(root, p);
  // An unreadable registry costs the second witness, so an empty answer below
  // would be narrower than it looks.
  const warnings = registryError ? [`WARNING: session registry: ${registryError}`] : [];
  const lines = [];
  for (const board of traced) {
    lines.push(describeBoard(board));
    lines.push(`  (${rel(board.file)}).`);
  }
  for (const pid of untraced) {
    lines.push(`a board is running for this project: pid ${pid}, address unknown`);
    lines.push(`  (${rel(registry)} has a session it started still running;`);
    lines.push(`  it left no ${rel(dir)} entry, so it predates briefboard ${since} —`);
    lines.push('  such a board cannot say where it listens).');
  }
  // Printing nothing would be indistinguishable from a command that failed to
  // look, and the one board neither witness can see has to be named.
  if (!traced.length && !untraced.length) {
    lines.push(`no board is running for this project: no live entry in ${rel(dir)}, and no`);
    lines.push(`  session running either. Only a board older than briefboard ${since} could be open`);
    lines.push('  unseen — those left no entry.');
  }
  // The way to a board this reading cannot reach. Since T-0375 the registry is
  // machine-wide, so "there is nothing here" and "there is nothing anywhere" are
  // different answers, and the second one is the one an orphaned board breaks.
  // Named without a count: the number would change under a reader for reasons
  // that have nothing to do with this project.
  const elsewhere = readAllBoardTraces().boards.some(
    (b) => b.alive && !traced.some((t) => t.pid === b.pid)
  );
  if (elsewhere) {
    lines.push('  (boards for other projects are running on this machine; "briefboard status --all-projects"');
    lines.push('  lists every one of them, a board whose project directory has been removed included.)');
  }
  // What "this project" means, said rather than left to be inferred: what makes
  // a board ours is the project its own entry names, and the entry outlives the
  // project because the registry is briefboard's and not the project's (T-0375).
  lines.push(`  (this project is ${root};`);
  lines.push(`  a board records the project it serves in its entry, and the entries are kept in`);
  lines.push(`  briefboard's own ${rel(dir)}, so another project's boards are never listed here.)`);
  return { lines, warnings, traced, untraced, removed, dir, registry, since };
}

/**
 * The machine-wide listing, and the answer to "how is an orphan found when
 * nobody stopped the board before removing its project" (T-0375). It is the same
 * reading and the same sentence per board as above; what it adds is the project
 * each board serves, and whether that directory is still there.
 */
function allBoardsReport({ sweep = true } = {}) {
  const removed = sweep ? sweepBoardTraces() : [];
  const { traced, dir, since } = openAllBoards();
  const lines = [];
  for (const board of traced) {
    lines.push(describeBoard(board, { subject: subjectOf(board) }));
    lines.push(`  (${board.file}).`);
    // Said only when it is true, and in the words of what was actually found:
    // on Windows a running board pins its own working directory, so removing its
    // project leaves an empty directory standing rather than nothing at all
    // (server/trace.js). Both readings mean the same thing for the reader — this
    // board is serving something that is not there any more.
    const gone = ORPHAN_STATES[board.projectState];
    if (gone) {
      lines.push(`  ${gone}, so nothing inside it can list or stop this board;`);
      lines.push(`  stop it with "briefboard stop --pid ${board.pid} --all-projects".`);
    }
  }
  if (!traced.length) lines.push(`no board is running on this machine: no live entry in ${dir}.`);
  // The limits of this reading, stated: it is wider than the project-scoped one
  // and it is not complete, and a reader who is not told that will conclude from
  // an empty answer that nothing is running anywhere.
  lines.push(`  (this is briefboard's own registry, so a board stays listed here after the project`);
  lines.push(`  it serves has been removed. Two boards it cannot see: one older than briefboard ${since},`);
  lines.push('  which left no entry at all, and one started before the registry moved out of the project,');
  lines.push('  which filed under that project — "briefboard status" inside it finds either.)');
  return { lines, warnings: [], traced, untraced: [], removed, dir, since };
}

// The sessions a given board is running right now, read from the registry rather
// than asked of the board: `stop` has to name them BEFORE it asks the board to
// go, and afterwards there is nothing left to ask.
function sessionsOfBoard(root, pid) {
  const { sessions } = readSessionRegistry(root);
  return sessions.filter((s) => s.status === 'running' && s.board === pid);
}

module.exports = {
  BOARD_EXITS,
  openBoards,
  openAllBoards,
  describeBoard,
  subjectOf,
  boardOrigin,
  chooseBoard,
  boardStatusReport,
  allBoardsReport,
  sessionsOfBoard,
  relTo,
  displayPath,
};
