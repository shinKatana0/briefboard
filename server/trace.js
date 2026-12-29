'use strict';

/**
 * The mark a running board leaves for other processes (T-0186), and the registry
 * those marks are filed in (T-0375).
 *
 * Nothing outside the board could see one before this: the port is not
 * guessable (a scan of 4571-4590, an arbitrary PORT, or a kernel-given number
 * with PORT=auto), and the only witness there was — a session record that
 * survives reconciliation as `running` — proves a board only while one of its
 * sessions is running, and says nothing at all otherwise.
 *
 * The trap this must not fall into: a board killed hard (SIGKILL, `taskkill /f`,
 * a reboot) never removes its file, so the file alone proves nothing. Every
 * reader checks the pid is alive — the same discipline reconcileSession()
 * applies to session records, and with the same limit: a pid the OS has since
 * handed to a stranger cannot be told apart from the original, because Node
 * cannot read another process's start time portably (T-0102).
 *
 * What lifts that limit for one reader, and why not for the readers here
 * (T-0404). An entry now records the start time of the process that wrote it —
 * a board can read its OWN, which is the one process Node has no trouble with,
 * and the entry is the one place where writer and subject are the same process.
 * A reader holding that string can compare it with what the pid carries now and
 * tell a live board from a stranger wearing its number. reconcileSession() does
 * exactly that, because a session record pinned to a dead board costs a task out
 * of every dispatch. The readers BELOW do not: the comparison needs the process
 * table, the table is a subprocess (a second of one on Windows), and these
 * readers run in every writing CLI command and at every board start, where the
 * question is only ever "which boards are there" — the sweep's own timing, and
 * not this card's.
 *
 * One file per pid rather than one per project: two boards may serve the same
 * project on different ports, and a single file would let the second to start
 * erase the first from the record and then delete the file for both. Per-pid
 * files also need no lock — each board writes only its own. That property is
 * what the move below had to preserve, and it survives it unchanged: a pid is
 * unique among the live processes of a machine, so one file per pid is still one
 * file per board wherever the files are kept.
 *
 * WHERE THE FILES ARE KEPT, and why they moved (T-0375). They used to live under
 * the project a board serves, which made the registry a part of the very thing
 * it describes:
 *
 *     worktree  ->  registry  ->  detached board
 *
 * A detached board correctly outlives its project — that is what detaching is
 * for — so a project removed while its board ran took the only record of that
 * board with it. Measured: seven detached boards from one card's worker ran for
 * more than a day after their worktrees were merged and deleted, unreachable by
 * `briefboard stop` because there was no longer a directory to read. They shut
 * down cleanly through POST /api/shutdown once they were found by hand with
 * `netstat`; nothing was wrong with the lifecycle, only with the way back to it.
 * The invariant that was violated:
 *
 *     discovery and identity metadata for a detached resource must live at
 *     least as long as the detached resource itself
 *
 * So the registry is briefboard's own directory now, not the project's, and each
 * entry carries a reference back to the project it serves rather than the other
 * way round. `readBoardTraces(project)` answers the same question it always did
 * by matching that reference; `readAllBoardTraces()` answers the one that could
 * not be asked before — which boards are running on this machine at all, whether
 * or not the directories they serve are still there.
 *
 * The project keeps one thing: a registry written by a briefboard from before
 * the move. Such a board files under its project and knows nothing of the
 * directory below, so a project-scoped read still looks there, or updating
 * briefboard while a board runs would orphan that board on the spot — the exact
 * failure this file exists to remove. Nothing writes there any more.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { atomicWrite } = require('./parser');
const { isProcessAlive, ownProcessStartTime, BACKLOG_PARTS } = require('./sessions');

// Runtime state about this machine, not something to commit — the same argument
// the project-local `.briefboard/` is made of, one level up.
const HOME_DIR_NAME = '.briefboard';
const BOARDS_DIR_NAME = 'boards';
// Where a detached board's own output goes (T-0378). Beside the registry rather
// than in it: readTraceDir only ever reads `<pid>.json`, so a log dropped among
// the entries would be invisible to it — but the two directories are read by
// different things at different times, and a `boards/` that holds anything but
// entries is a directory nobody can empty without thinking about logs.
const LOGS_DIR_NAME = 'logs';
// Where a board from before the move files its own trace. Nothing writes there
// any more: the detach log was the last thing that did, and it left with T-0378,
// which put everything a running board holds outside the project it serves.
const LEGACY_DIR_PARTS = ['.briefboard', 'boards'];
const TRACE_FILE_RE = /^(\d+)\.json$/;

/**
 * What an entry's `host` may be (T-0397). Half of a project-scoped reading comes
 * from the pre-move directory above — inside the repository, so any repository
 * can ship one — and boardOrigin() in server/boardstatus.js builds
 * `http://<host>:<port>` out of this field for `briefboard stop` to POST to. One
 * `/`, `?` or `@` in it and that string is a URL naming a host the repository
 * chose rather than the one the entry appears to name: `evil.example/x?` makes
 * the origin `http://evil.example/x?:4571`, whose authority is evil.example:80
 * and whose port folds harmlessly into the query.
 *
 * So the rule is the SHAPE of a host and not a list of characters to refuse — a
 * blacklist is the wrong shape for "this must not be able to end the authority".
 * A hostname or IPv4 literal is letters, digits, dots and hyphens; an IPv6
 * literal is hex digits, colons and dots, bare or in the brackets boardOrigin
 * puts round it. 253 is the longest a hostname may be (RFC 1035), 45 the longest
 * an IPv6 literal with an embedded IPv4 address can be.
 */
const HOST_RE = /^(?:[A-Za-z0-9.-]{1,253}|[0-9A-Fa-f:.]{2,45}|\[[0-9A-Fa-f:.]{2,45}\])$/;
// The reason, worded so both the listing and `stop`'s refusal can say it, and
// deliberately WITHOUT the value: that string is the untrusted one, and printing
// it raw to a terminal is the class T-0432 is introducing one sanitiser for.
const HOST_REJECTED = 'the host it records is not a hostname or an IP address';

/**
 * Text read out of a file that lives in the project, made safe to put on a line
 * of a terminal (T-0432, T-0436).
 *
 * WHERE IT LIVES is the whole of T-0436. The helper was written inside
 * tools/task.mjs, a CLI entry point that nothing can require, so the four other
 * prints of this same text could not reach it without a second copy of the rule.
 * It is here rather than in server/parser.js because this module reads two of
 * the three such files — a board's registry entry, and .briefboard/installed.json
 * through boardVersion() below — and because judgeHost() is the other guard on
 * the same data: two rules about one entry, read in one place. The third is the
 * session registry, whose only printer is the CLI. parser.js is about the
 * backlog format, and bin/briefboard-init.mjs, one of the three callers, loads
 * no parser at all.
 *
 * None of those files is the board's own word. A project-scoped reading still
 * takes half of the registry from <project>/.briefboard/boards/ — inside the
 * repository, so any repository can ship one (T-0397) — and installed.json is in
 * the project too. None of them is repaired on the way in: a record dropped for
 * a field a reader dislikes is a board or a session gone invisible (T-0388,
 * T-0415). So this is where that text stops being trusted, at the one place it
 * reaches a terminal and nowhere earlier.
 *
 * The range is what a terminal ACTS on rather than shows: C0 (a CR redraws the
 * line just printed, an ESC opens a control sequence), DEL, and C1 — where a
 * lone U+009B is a CSI introducer all by itself, which is why the whole range
 * and not just ESC.
 *
 * Replaced by its own code, never deleted: a path silently shortened is one
 * somebody will try to cd into, while \x1b in the middle of a row says the
 * record is hostile rather than short. Everything else passes through byte for
 * byte — a Windows path's backslashes and drive letter, a non-ASCII directory
 * name, spaces in a project name are ordinary text and none of this function's
 * business. Escaping is also what makes padEnd() honest again: once nothing in
 * the string moves the cursor, its length is the width it prints at.
 */
const TERMINAL_ACTIVE_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const termSafe = (value) =>
  String(value).replace(
    TERMINAL_ACTIVE_RE,
    (ch) => '\\x' + ch.codePointAt(0).toString(16).padStart(2, '0')
  );

const TRACE_VERSION = 1;
const MANIFEST_PARTS = ['.briefboard', 'installed.json'];
// The release that started writing a trace: a board from anything older leaves
// none, which is the one case a reader still cannot see (see tools/task.mjs).
const TRACE_SINCE = '0.2.0';

/**
 * Briefboard's own directory. Read at every call rather than once at load: a
 * test sets BRIEFBOARD_HOME so that its boards never file themselves in the
 * home of the person running the suite, and a value read at load would depend on
 * which require happened first.
 */
function briefboardHome() {
  const configured = process.env.BRIEFBOARD_HOME;
  if (configured && configured.trim()) return path.resolve(configured.trim());
  // os.homedir() can still come back empty on an account with nothing set. The
  // temp directory is a poor registry — it is swept by the machine — but it is a
  // real absolute path, and the alternative is filing `boards` relative to
  // whatever the process's cwd happens to be.
  const home = os.homedir();
  return path.join(home || os.tmpdir(), HOME_DIR_NAME);
}

const boardsDir = () => path.join(briefboardHome(), BOARDS_DIR_NAME);
const logsDir = () => path.join(briefboardHome(), LOGS_DIR_NAME);
const tracePathFor = (pid = process.pid) => path.join(boardsDir(), `${pid}.json`);
const legacyDirFor = (project) => path.join(project, ...LEGACY_DIR_PARTS);

/**
 * The form a project path is compared in. Two spellings of one directory must
 * not make a board somebody else's: the registry matches a board to its project
 * by the path the board recorded, and the reader's path is whatever its caller
 * was given. `path.resolve` settles `.`, `..` and a trailing separator; the case
 * fold is for Windows, where `C:\Repo` and `c:\repo` are one directory.
 *
 * Not a substitute for realpath: two paths that differ by a symlink are still
 * two keys here. Resolving links would be a filesystem call on a directory that
 * may no longer exist, which is the case this whole file is about.
 */
function projectKey(dir) {
  return process.platform === 'win32'
    ? path.resolve(String(dir || '')).toLowerCase()
    : path.resolve(String(dir || ''));
}

/**
 * What has become of the directory an entry names — the half that made this card:
 * an entry may point at a project that is no longer there, and the board it names
 * may be running all the same.
 *
 * Three states rather than a boolean, because "removed" is measured, not
 * imagined. On Windows a live process PINS its own working directory: removing
 * the project of a running detached board takes everything inside it and fails
 * on the directory itself with EPERM (measured on Windows 11, node v24.18.0,
 * 2026-08-25). So the incident this card is about leaves an EMPTY DIRECTORY
 * standing, and a check for `existsSync` alone would call that project present
 * and mark nothing. The backlog is what makes a directory a briefboard project —
 * it is the file the board and the session runner read — so its absence is the
 * fact worth reporting, and it is a different fact from the directory being gone.
 *
 *   'present'       the directory is there and still holds the backlog
 *   'missing'       the directory itself is gone
 *   'not-a-project' the directory is there and the backlog is not
 */
function projectStateOf(project) {
  if (!fs.existsSync(project)) return 'missing';
  return fs.existsSync(path.join(project, ...BACKLOG_PARTS)) ? 'present' : 'not-a-project';
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Which briefboard is running — not whatever version the project's package.json
// carries. `init` copies server/ into a user's project and no package.json with
// it, so there the file next to the runtime is the USER's and its version would
// be a lie; the install manifest is the record of the copy that was installed.
function boardVersion(project, installRoot) {
  const pkg = readJsonFile(path.join(installRoot, 'package.json'));
  if (pkg && pkg.name === 'briefboard' && typeof pkg.version === 'string') return pkg.version;
  const manifest = readJsonFile(path.join(project, ...MANIFEST_PARTS));
  return manifest && typeof manifest.version === 'string' ? manifest.version : '';
}

/**
 * `since` is here for the fixtures alone. A board writes its own entry and
 * nothing else's, so the start time it records is its own by construction; an
 * explicit one is how a test stages an entry for a pid this process does not
 * hold, and how it stages one from before the field existed (pass '').
 */
function writeBoardTrace(project, { port, host, installRoot, pid = process.pid, since = null }) {
  const file = tracePathFor(pid);
  const own = ownStartTime(pid, since);
  const trace = {
    trace: TRACE_VERSION,
    pid,
    port,
    host,
    // The reference back to the project, and the only thing that files this
    // board under one: it is written down because the directory it names may be
    // gone by the time anybody reads this.
    project: path.resolve(project),
    version: boardVersion(project, installRoot),
    startedAt: new Date().toISOString(),
    // Which PROCESS this is, as against which pid — the moment the OS says the
    // process holding that pid began, in the process table's own spelling.
    //
    // `startedAt` above is this board's own clock and identifies the board's
    // RUN; it cannot tell the board from a stranger the OS hands the pid to
    // after the board is killed hard, because the entry the stranger inherits is
    // this one and it goes on agreeing (T-0404). The start time can: a pid is
    // re-issued, a pid AND a start time are not. That is the same token
    // survivingLeftovers() compares for a session's descendants, and the header
    // above says why this file could not have it before — Node cannot read
    // another process's start time, but it can read its own, and the entry is
    // the one place where the process writing it is the process being described.
    //
    // Empty when the table cannot be read: a field nobody could write reads as
    // 'unknown' to every reader of it, never as a disagreement.
    since: own.since,
    // And, when it is empty, which way the machine said nothing — so that a
    // reader can tell a board that ASKED and was refused from an entry written
    // before there was anything to ask (T-0495). Absent when the field is
    // filled, because there is then nothing it could add.
    ...(own.unknown ? { sinceUnknown: own.unknown } : {}),
  };
  atomicWrite(file, `${JSON.stringify(trace, null, 2)}\n`);
  return { file, trace };
}

/**
 * The start time to file this entry under, and why it is missing when it is.
 *
 * Only a board writing its OWN entry can say why: that is the one case where
 * something was asked and refused. An entry staged for another pid, or staged
 * empty on purpose, carries no reason — and must not, because a reason is what
 * tells a reader the entry is NOT one from before the field existed, which is
 * exactly what those two are standing in for.
 */
function ownStartTime(pid, since) {
  if (typeof since === 'string' || pid !== process.pid) {
    return { since: typeof since === 'string' ? since : '', unknown: '' };
  }
  return ownProcessStartTime();
}

/**
 * Never throws: this runs on the way out, where an exception would replace the
 * exit code the caller is leaving with.
 *
 * `project` is not decoration. The registry is shared by every project on the
 * machine now, so a board says which project it is removing an entry for and an
 * entry filed under another one is left alone — a pid is unique among live
 * processes, but a file is not a process, and the one case where the two come
 * apart is exactly a pid the OS has handed on.
 */
function removeBoardTrace(project, pid = process.pid) {
  try {
    const file = tracePathFor(pid);
    const data = readJsonFile(file);
    if (data && typeof data.project === 'string' && projectKey(data.project) !== projectKey(project)) {
      return false;
    }
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The address half of an entry. An entry whose host is unusable is NOT dropped —
 * the rule T-0388 and T-0415 settled for a bad `logPath`, for the same reason:
 * the record is a board, and hiding a board is worse than refusing to dial it.
 * It loses its address and carries the reason in its place.
 *
 * An entry with NO host is not the same thing and keeps its old meaning: a board
 * that recorded none is dialled on the loopback address, which is what one that
 * bound every interface answers on.
 */
function judgeHost(value) {
  if (typeof value !== 'string' || value === '') return { host: '', hostError: '' };
  return HOST_RE.test(value) ? { host: value, hostError: '' } : { host: '', hostError: HOST_REJECTED };
}

function judgeTrace(dir, name, { selfPid, isAlive }) {
  const match = TRACE_FILE_RE.exec(name);
  if (!match) return null;
  const pid = Number(match[1]);
  const data = readJsonFile(path.join(dir, name)) || {};
  const project = typeof data.project === 'string' ? data.project : '';
  return {
    pid,
    file: path.join(dir, name),
    port: Number.isInteger(data.port) ? data.port : null,
    ...judgeHost(data.host),
    version: typeof data.version === 'string' ? data.version : '',
    startedAt: typeof data.startedAt === 'string' ? data.startedAt : '',
    project,
    projectState: project ? projectStateOf(project) : null,
    // A record that disagrees with the name it is filed under is not trusted
    // to name a process: the file name is what the reader checks liveness on.
    alive: data.pid === pid && pid !== selfPid && isAlive(pid),
  };
}

function readTraceDir(dir, { selfPid, isAlive }) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const boards = [];
  for (const name of names.sort()) {
    const board = judgeTrace(dir, name, { selfPid, isAlive });
    if (board) boards.push(board);
  }
  return boards;
}

/**
 * Every board on this machine, each already judged: `alive` is a liveness check
 * on the pid, never the presence of the file.
 *
 * `selfPid` is the caller's own pid — a trace claiming it was written by someone
 * who is not the caller, so the pid has been reused and the board it named is
 * gone (the same argument reconcileSession() makes about a session's board).
 *
 * This is the only reading that can see a board whose project directory has been
 * removed, and it is deliberately not scoped to anything: a caller that wants
 * one project's boards asks readBoardTraces() below.
 */
function readAllBoardTraces({ selfPid = process.pid, isAlive = isProcessAlive } = {}) {
  const dir = boardsDir();
  return { dir, boards: readTraceDir(dir, { selfPid, isAlive }) };
}

/**
 * The boards of one project: those whose entry names it, plus any left in the
 * project's own directory by a briefboard from before the registry moved.
 *
 * An entry the machine registry cannot attribute — unreadable, or written
 * without a project — belongs to no project and is reported by
 * readAllBoardTraces() alone. Filing it under whichever project happened to ask
 * would be a guess, and a stale one of those is what makes a reader announce a
 * board that is not there.
 */
function readBoardTraces(project, { selfPid = process.pid, isAlive = isProcessAlive } = {}) {
  const key = projectKey(project);
  const { dir, boards: all } = readAllBoardTraces({ selfPid, isAlive });
  const boards = all.filter((b) => b.project && projectKey(b.project) === key);
  const legacyDir = legacyDirFor(project);
  const seen = new Set(boards.map((b) => b.pid));
  for (const board of readTraceDir(legacyDir, { selfPid, isAlive })) {
    // The file is under the project by construction, so an entry there that
    // names no project is still this project's — that is what its location said.
    if (!seen.has(board.pid)) boards.push({ ...board, legacy: true, projectState: projectStateOf(project) });
  }
  boards.sort((a, b) => a.pid - b.pid);
  return { dir, legacyDir, boards };
}

/**
 * Called by a board as it starts, and by the commands that write — it clears out
 * the boards that were killed before they could remove their own file, so a pid
 * the OS later hands to a stranger has less chance of making a reader announce a
 * board that is not there.
 *
 * The sweep of the machine registry is not scoped to `project`, and that is the
 * point rather than an oversight: an entry whose process is gone names no board,
 * so no project owns it, and a stale entry left by a project that has since been
 * DELETED would otherwise never be swept by anybody. `project`, when given, adds
 * that project's own pre-move directory, which only a reader who knows the
 * project can reach.
 */
function sweepBoardTraces(project = null, options = {}) {
  const { selfPid = process.pid, isAlive = isProcessAlive } = options;
  const boards = readAllBoardTraces({ selfPid, isAlive }).boards;
  if (project) boards.push(...readTraceDir(legacyDirFor(project), { selfPid, isAlive }));
  const removed = [];
  for (const board of boards) {
    if (board.alive) continue;
    try {
      fs.rmSync(board.file, { force: true });
      removed.push(board.pid);
    } catch {
      /* a file we cannot remove is one the next reader still judges by its pid */
    }
  }
  return removed;
}

module.exports = {
  HOST_REJECTED,
  termSafe,
  TRACE_SINCE,
  TRACE_VERSION,
  briefboardHome,
  boardsDir,
  logsDir,
  projectStateOf,
  legacyDirFor,
  projectKey,
  tracePathFor,
  writeBoardTrace,
  removeBoardTrace,
  readBoardTraces,
  readAllBoardTraces,
  sweepBoardTraces,
};
