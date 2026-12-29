'use strict';

/**
 * briefboard server — zero dependencies (Node >= 21).
 *
 * The task actions below are the keys of TASK_ACTIONS, all of them: this list
 * had gone three short (T-0229), so tests/docs.test.js now counts it against
 * that map rather than trusting the next reader to.
 *
 *   / (and /index.html) → ui/index.html
 *   /api/board   → parsed tasks JSON
 *   /api/brief/T-0007-01 → brief file content
 *   /api/task    (POST) → create a task in status backlog (the board's "+" button)
 *   /api/item    (POST) → accept one external item against the contract in
 *                         server/item-schema.v1.json (T-0485). Loopback callers
 *                         only. Writes doc/items.md; creates no task and moves
 *                         no task's status
 *   /api/item    (GET)  → every stored item, as readItems() reads them —
 *                         evidence class already derived, revisions marked
 *                         current/superseded (T-0489). Loopback callers only.
 *                         Read-only: this is the only route by which the board's
 *                         presentation reaches doc/items.md, and it writes nothing
 *   /api/decision (POST) → record one durable human decision through
 *                         appendDecision() (T-0509). Loopback callers only. The
 *                         actor is given and never inferred; writes
 *                         doc/decisions.md and never doc/backlog.md, so this is
 *                         no second route to a lifecycle transition
 *   /api/decision (GET)  → every stored decision, as readDecisions() reads them.
 *                         Loopback callers only, read-only
 *   /api/task/T-0007/cancel (POST) → narrow backlog|open -> cancelled transition
 *   /api/task/T-0007/open   (POST) → narrow backlog -> open transition,
 *                                    optionally starting a briefing session
 *   /api/task/T-0007/backlog (POST) → narrow open -> backlog transition, stopping
 *                                    a briefing session that is still running
 *   /api/task/T-0007/brief-draft (POST) → preview, save or approve a first brief locally
 *   /api/task/T-0007/briefing (POST) → starts a briefing session on a task that
 *                                    is ALREADY in open; changes no status
 *   /api/task/T-0007/start  (POST) → narrow ready -> in_progress transition,
 *                                    optionally starting an isolated worker session
 *   /api/task/T-0007/rework (POST) → narrow review -> in_progress transition, the
 *                                    same isolated worker session on the round's
 *                                    own branch; refuses when it is gone (T-0329)
 *   /api/task/T-0007/resume (POST) → starts that same isolated worker session on a
 *                                    task ALREADY in in_progress whose session is
 *                                    gone; changes no status at all (T-0333)
 *   /api/task/T-0007/answer (POST) → appends an answer to the description of a
 *                                    task waiting on session questions
 *   /api/task/T-0007/profile (POST) → sets the task's run profile and nothing
 *                                    else; no status, no session (T-0108)
 *   /api/task/T-0007/labels (POST) → replaces the task's label list and nothing
 *                                    else; any status, no session (T-0279)
 *   /api/task/T-0007/review (POST) → starts the review session on a task that is
 *                                    ALREADY in review; changes no status
 *   /api/task/T-0007/done   (POST) → narrow review -> done transition, refused
 *                                    while the task's branch is not merged and
 *                                    while the merge check could not be made at
 *                                    all; the answer says what it rested on
 *   /api/task/T-0007/remove-worktree (POST) → removes that task's worktree under
 *                                    the rules of T-0099; writes no backlog
 *   /api/git/T-0007         → what git says about that task: branch, merged,
 *                             worktree, whether its tree is clean (T-0148)
 *   /api/sessions           → agent session registry, uncached, with what each
 *                             task cost and what the watchdog found (T-0159)
 *   /api/session/T-0007/log → the tail of that session's log, as text
 *   /api/session/T-0007/stop (POST) → kills that session
 *   /api/shutdown (POST) → stops the board process (loopback callers only)
 *   /events      → SSE stream: "changed {delta}" when doc/ changes (T-0160),
 *                  "sessions" when a session starts or ends, and "shutdown"
 *                  once when the board is stopping for good
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const {
  parseBacklog,
  nowStamp,
  updateBacklog,
  findBriefFile,
  addTask,
  blockingDependencies,
  awaitsAnswer,
  reworkRound,
  parseReviewRecords,
  reviewCoverage,
  recordReviewExit,
  restoreReviewExit,
  appendDescriptionSection,
  archivePathFor,
  readArchivedTasks,
  ANSWERS_SECTION,
  ANSWER_STATUSES,
  SESSION_QUESTIONS_HEADING,
  PRIORITIES,
  STATUSES,
  TASK_TYPES,
  checkLabels,
  LOCK_TIMEOUT_CODE,
  STORE_READ_REASONS,
} = require('./parser');
const { createSessionRunner, resolveReviewCommand } = require('./sessions');
const { createGitOps, BRANCH_PREFIX, WORKTREE_DIR_PARTS } = require('./git');
const { mergeCheck } = require('./closing');
const {
  createWatchdog,
  parseInterval: parseWatchdogInterval,
  INTERVAL_ENV: WATCHDOG_INTERVAL_ENV,
} = require('./watchdog');
const { briefboardHome, writeBoardTrace, removeBoardTrace, sweepBoardTraces } = require('./trace');
const { isLoopbackAddress, isLoopbackHost, isLoopbackRemote } = require('./loopback');
const { acceptItem, itemBodyRefusal, readItems } = require('./items');
const { appendDecision, buildDecisionRecord, readDecisions } = require('./decisions');
const { contentSecurityPolicy } = require('./csp');
const {
  DEFAULT_PORT,
  parsePort,
  portCandidates,
  listenWithFallback,
  loopbackShadowMessage,
} = require('./listen');
const { readModelSettings, createModelClient } = require('./model');
const { extractCriteria } = require('./acceptance-review');
const { createStorageInventory } = require('./storage-inventory');
const { createStorageHistory, thresholds: storageThresholds } = require('./storage-history');
const { createStoragePolicy, createStorageAdmission, scopeKey: storageScopeKey, MIB } = require('./storage-policy');
const { createStorageCleanup, validDays: validCleanupDays, TOKEN: CLEANUP_TOKEN } = require('./storage-cleanup');
const { INSIGHTS_ROUTES, insightsResponse } = require('./insights-api');
const { observeTaskFact } = require('./insights');
const { windowsCleanupAuthority, inspectWindowsCleanupAuthority } = require('./windows-cleanup-authority');


const ROOT = path.resolve(__dirname, '..');
const packageVersion = (() => {
  try {
    if (!fs.existsSync(path.join(ROOT, 'bin', 'briefboard-init.mjs'))) return null;
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    if (pkg.name === 'briefboard' && /^[0-9]+[.][0-9]+[.][0-9]+$/.test(pkg.version)) return pkg.version;
  } catch { /* A copied board can run without package metadata. */ }
  return null;
})();
// AGENTBOARD_ROOT lets a single installation serve any project:
//   AGENTBOARD_ROOT=/path/to/project node ~/tools/briefboard/server/server.js
const PROJECT = process.env.AGENTBOARD_ROOT ? path.resolve(process.env.AGENTBOARD_ROOT) : ROOT;
const DOC_DIR = path.join(PROJECT, 'doc');
const BRIEF_DIR = path.join(DOC_DIR, 'brief');
const BACKLOG = path.join(DOC_DIR, 'backlog.md');
// The closed tasks moved out by `tools/task.mjs archive` (T-0156). The board is
// read by a human, so it shows them exactly as before: archiving takes nothing
// off the board, it only takes tokens off an agent reading the backlog file.
// The server never writes this file - see boardTasks().
const ARCHIVE = archivePathFor(BACKLOG);
const UI_HTML = path.join(ROOT, 'ui', 'index.html');
// A port asked for by hand is honoured or refused, never quietly swapped; only
// the default may fall back to a neighbour (server/listen.js).
const PORT_EXPLICIT = Boolean(process.env.PORT && process.env.PORT.trim());
let PORTS;
try {
  PORTS = portCandidates(PORT_EXPLICIT ? parsePort(process.env.PORT) : DEFAULT_PORT, PORT_EXPLICIT);
} catch (e) {
  console.error(`briefboard: ${e.message}`);
  process.exit(1);
}
// Bind to loopback by default so the board and its writing endpoints (create a
// task, cancel it, move it to open, start it, answer its session) are not
// exposed to the LAN without authentication. A public bind is opt-in only, via
// AGENTBOARD_HOST.
const HOST = process.env.AGENTBOARD_HOST || '127.0.0.1';
const storage = createStorageInventory({ boardProject: PROJECT, rootsConfig: process.env.BRIEFBOARD_STORAGE_ROOTS,
  limitsForScan: () => {
    const { entries, files, directories, timeMs, largest } = storagePolicy.effective();
    return { entries, files, directories, timeMs, largest };
  },
  onObservation: value => storageHistory.observe(value) });
const storageHistory = createStorageHistory({ home: briefboardHome(), boardProject: PROJECT,
  config: process.env.BRIEFBOARD_STORAGE_ALERTS, conflicts: storage.inConfiguredRoot });
const storagePolicy = createStoragePolicy({ home: briefboardHome(), boardProject: PROJECT, scopes: storage.policyScopes,
  profiles: () => sessionRunner.profiles, conflicts: storage.inConfiguredRoot,
  thresholds: storageThresholds(process.env.BRIEFBOARD_STORAGE_ALERTS),
  verifyScopes: storage.checkConfiguredRoots, windowsAuthority: inspectWindowsCleanupAuthority });
const storageAdmission = createStorageAdmission({ policy: storagePolicy, projectBudget: storage.projectUsage,
  observe: id => storage.observeWorkVolume(path.join(PROJECT, ...WORKTREE_DIR_PARTS, id)) });
const cleanupLabels = (process.env.BRIEFBOARD_CLEANUP_PREVIEW_LABELS || '').slice(0, 1024)
  .split(',').map(label => label.trim()).filter(Boolean).slice(0, 12);
const storageCleanup = createStorageCleanup({
  project: PROJECT,
  home: briefboardHome(),
  enabled: process.env.BRIEFBOARD_MANAGED_DISPOSABLE === '1',
  local: isLoopbackHost(HOST),
  previewLabels: cleanupLabels,
  projectRoots: storage.configuredRoots(),
  checkConfiguredRoots: storage.checkConfiguredRoots,
  getWindowsAuthority: windowsCleanupAuthority,
});
const CLEANUP_ROUTES = new Set(['/api/storage/cleanup/preview', '/api/storage/cleanup/run', '/api/storage/cleanup/policy']);
const STORAGE_POLICY_ROUTES = new Set(['/api/storage/settings', '/api/storage/settings/preview',
  '/api/storage/settings/save', '/api/storage/settings/reset', '/api/storage/override']);
// A bare HOST decided the bind here too, and no longer does (T-0395).
// AGENTBOARD_HOST is briefboard's own name and is opt-in by construction; HOST
// is not — tcsh and csh set it per shell, and CI images and toolchain wrappers
// set it as well. So it arrives set by someone who never chose it for this
// program, and moving the board off loopback is the same move that short-circuits
// hostAllowed() to true for every request, leaving sameOrigin() — which passes
// for any client sending no Origin and no Referer — alone in front of the
// writing endpoints.
//
// Held rather than acted on, and reported once on the way up: a deliberate user
// must not be broken in silence. Only a value that WOULD have changed the bind
// is worth a line — a loopback HOST bound where the default binds anyway, and
// saying so would put a notice on every csh user's terminal for nothing.
const HOST_IGNORED =
  !process.env.AGENTBOARD_HOST && process.env.HOST && !isLoopbackHost(process.env.HOST)
    ? process.env.HOST
    : '';
// The names this board answers to on top of its own loopback address, for a
// reverse proxy that forwards the browser's Host instead of rewriting it to the
// upstream (nginx rewrites by default; `proxy_set_header Host $host` does not).
// Declared, like every other value the board cannot work out for itself
// (T-0108, T-0116) — see hostAllowed().
const ALLOWED_HOSTS = (process.env.BRIEFBOARD_ALLOWED_HOSTS || '')
  .split(',')
  .map((name) => name.trim().toLowerCase())
  .filter(Boolean);
// Names the board in the header and the tab title, so two projects' boards are
// told apart at a glance. Capped and single-line because it lands in a browser
// tab; the folder name is the default because briefboard is not a Node-only
// tool and package.json may not exist.
const PROJECT_NAME_MAX = 60;
// Cut by code point, not by UTF-16 unit: slicing a folder name mid-surrogate
// would put a lone half of an emoji into the JSON and the tab title.
const PROJECT_NAME = [
  ...((process.env.BRIEFBOARD_NAME || '').trim() || path.basename(PROJECT) || PROJECT).replace(/\s+/g, ' '),
]
  .slice(0, PROJECT_NAME_MAX)
  .join('');
// Cap on concurrent SSE connections; each open /events request holds a socket
// and a Set entry, so an unbounded Set is a trivial resource-exhaustion vector.
const MAX_SSE_CLIENTS = Number(process.env.MAX_SSE_CLIENTS) || 50;

// The task actions have no pattern of their own here: TASK_ACTION_RE is built
// from TASK_ACTIONS, next to the map itself, so the set of actions is written
// once (T-0229).
//
// The read half of closing a task (T-0148): a GET, because it changes nothing.
const GIT_STATE_RE = /^\/api\/git\/(T-\d{4})$/;
// The same strict id pattern guards the session routes: the log a request can
// reach is chosen by looking that id up in the registry, so an id that is not
// literally T-NNNN never gets as far as a filesystem path.
const SESSION_ACTION_RE = /^\/api\/session\/(T-\d{4})\/(log|stop)$/;

// ---------- limits for the endpoints that take a JSON body ----------
// The endpoints are anonymous, so an unbounded `body += chunk` would be a
// trivial memory-exhaustion DoS.
const MAX_BODY_BYTES = 16 * 1024;
// Enforced here because the client is never trusted: the board's form carries
// the same maxlength attributes, but a hand-made request does not.
const MAX_TITLE_LEN = 200;
const MAX_DESCRIPTION_LEN = 4000;

// ---------- agent sessions (T-0076, T-0084) ----------
// Opt-in per kind: with neither command set nothing is ever spawned. Both are
// read from the environment here. The packaged first launch can separately
// opt into fixed local presets. Browser requests never contain commands.
// Two variables configure the review session and the newer one wins; which is
// decided inside sessions.js and asked for here, so the board and the runner can
// never answer differently about whether that session exists (T-0305).
const review = resolveReviewCommand(process.env);
const sessionRunner = createSessionRunner({
  project: PROJECT,
  managedOrdinaryLogs: storageCleanup,
  admitWorker: storageAdmission.check,
  ordinaryPolicy: async () => {
    await storagePolicy.reload();
    const { segmentMiB, runMiB, successfulDays } = storagePolicy.effective();
    return { segmentBytes: segmentMiB * MIB, segmentCount: runMiB / segmentMiB, retainDays: successfulDays };
  },
  command: process.env.BRIEFBOARD_SESSION_CMD,
  workerCommand: process.env.BRIEFBOARD_WORKER_CMD,
  // The review session (T-0122). Unset = the board offers no such action at all,
  // exactly as an unset worker command starts nothing.
  orchestratorCommand: review.command,
  orchestratorEnvName: review.envName,
  // What turns a bare worktree into one the project's own tests can run in
  // (T-0150). Unset is the normal case for a project with no dependencies, and
  // then nothing is run and nothing is said about it.
  setupCommand: process.env.BRIEFBOARD_SETUP_CMD,
  // How long that command may take (T-0328). The default bounds somebody else's
  // install, which briefboard cannot measure, so a project that knows its own
  // install can never legitimately run that long says so here rather than
  // holding the drop for ten minutes. Passed raw and normalized in sessions.js,
  // exactly like the cap below.
  setupTimeoutMs: process.env.BRIEFBOARD_SETUP_TIMEOUT_MS,
  maxSessions: process.env.BRIEFBOARD_SESSION_MAX,
  // The run profiles the user declared (T-0108). briefboard reads them as
  // opaque strings; what they mean lives in the command templates above.
  profiles: process.env.BRIEFBOARD_PROFILES,
  // How to read a token count out of a session's log, in the user's own words
  // (T-0116). Unset is the normal case: the board then reports the time a task
  // took and claims nothing about tokens.
  tokensPattern: process.env.BRIEFBOARD_TOKENS_RE,
  // Whether those matches are added up or the last one is the total (T-0116):
  // the two logs are indistinguishable, so only the user can say which it is.
  tokensMode: process.env.BRIEFBOARD_TOKENS_MODE,
  insightsAttribution: process.env.BRIEFBOARD_INSIGHTS_ATTRIBUTION,
  loopback: isLoopbackHost(HOST),
  onChange: () => {
    broadcastSessions();
    // A session ending is half of what the watchdog compares, and the half that
    // creates the discrepancies worth catching (T-0159).
    watchdog.schedule();
  },
});

const agentCenter = require('./agent-presets').createAgentCenter(
  PROJECT, sessionRunner, isLoopbackHost(HOST) && process.env.BRIEFBOARD_SETUP_UI === '1'
);

// Reading git state and removing a worktree (T-0148). Bound to the project once,
// like everything else here: no request supplies a path or a branch name.
const gitOps = createGitOps({ project: PROJECT });

// What an agent claimed against what git and the registry show (T-0159). It
// reads both through the objects above and writes nothing; its findings ride
// along with /api/sessions, because they are the same kind of state — true of
// the project right now, and untouched by the backlog's mtime that /api/board is
// cached against (T-0077).
const watchdog = createWatchdog({
  survey: () => gitOps.survey(),
  snapshot: watchdogSnapshot,
  onChange: () => broadcastSessions(),
  // How rarely it may ask git, or `off`. Read here and only here, like every
  // other setting the board takes from its environment; parsed here too, because
  // the floor is what the environment is allowed to move and the watchdog itself
  // takes a resolved number (T-0228).
  intervalMs: parseWatchdogInterval(process.env[WATCHDOG_INTERVAL_ENV]),
});

// The model client (T-0347). Read here with everything else the board takes from
// its environment, and read once: no request can supply, extend or override it,
// exactly as with the session commands above.
//
// Unset is the normal case and means the feature does not exist — no client
// worth calling, no probe, and not a line in the banner. A half-configuration is
// the only case that says anything, because setting one of the two variables and
// not the other is a mistake that would otherwise stay silent until the first
// call.
const modelSettings = readModelSettings(process.env);
for (const warning of modelSettings.warnings) console.warn(`WARNING: ${warning}`);
const model = createModelClient(modelSettings);

// The board as the watchdog needs it: a status per task, and the sessions this
// board has records for. The tasks come out of the cache /api/board is served
// from, so a scan re-reads the backlog only when it has actually changed; they
// are re-parsed rather than kept as a second copy, because a copy would be one
// more thing that can disagree with the board.
function watchdogSnapshot() {
  let tasks = [];
  try {
    refreshBoard(boardStats());
    tasks = [...board.byId.values()].map((json) => JSON.parse(json));
  } catch {
    /* the backlog is unreadable: there is nothing to compare git against */
  }
  return { tasks, sessions: sessionRunner.list() };
}

// Answers `{ session, elsewhere }`, where `session` is
// 'started' | 'disabled' | 'already-running' | 'limit' | 'error' |
// 'unknown-profile' (T-0108), plus the refusals of an isolated session:
// 'no-git' | 'not-a-repo' | 'worktree-failed' (T-0091), 'setup-failed' |
// 'setup-timeout' (T-0150).
//
// `elsewhere` is only ever true beside 'already-running', and it says WHOSE
// session refused the dispatch: another live board's, rather than one of this
// board's own (T-0390). It travels beside the reason rather than as one, because
// what the caller reports is the same fact in both cases — a session is already
// running on this task — and only what the caller UNDOES differs. A second
// refusal class invented for that would make every reader of PROTOCOL §3.6 and
// of BOARD_EXITS learn a distinction that is none of their business.
async function startSessionFor(id, options) {
  try {
    const result = await sessionRunner.startSession(id, options);
    if (result.started) return { session: 'started', elsewhere: false };
    return { session: result.reason, elsewhere: result.elsewhere === true };
  } catch (e) {
    // Last net: a session failure must never turn a completed transition into a 500.
    console.error(`session ${id}: unexpected failure: ${e.message}`);
    return { session: 'error', elsewhere: false };
  }
}

// ---------- SSE ----------
const clients = new Set();

// Carries what changed, so a board with a thousand tasks does not pull the whole
// list back for a single status edit (T-0160). Correctness comes first and is
// the client's rule, not the payload's: a delta says which version it applies
// to, and a client that is anywhere else reloads everything.
function broadcast() {
  let body;
  try {
    refreshBoard(boardStats());
    body = boardDeltaJson();
  } catch {
    // The backlog vanished or became unreadable. Say nothing about versions:
    // with no `v` to match, every client falls back to a full reload and learns
    // from /api/board what state the file is in.
    pendingIds.clear();
    body = `{"base":${sentVersion},"full":true}`;
  }
  const frame = `data: changed ${body}\n\n`;
  for (const res of clients) res.write(frame);
  // The other half of what the watchdog compares: a status was written, so what
  // it means may have changed even though git did not move (T-0159).
  watchdog.schedule();
}

// Its own event, not 'changed': a session starting or dying leaves the backlog
// untouched, so a board that answered this by re-reading /api/board would get a
// 304 off that response's ETag and learn nothing (T-0077).
function broadcastSessions() {
  for (const res of clients) res.write('data: sessions\n\n');
}

// A third event, and sent exactly once: every open tab has to tell "I stopped
// this board" from "the connection dropped" (T-0082). Only the deliberate exit
// sends it, so a Ctrl+C or a crash still leaves the board reconnecting.
function broadcastShutdown() {
  for (const res of clients) {
    try {
      res.write('data: shutdown\n\n');
      res.end();
    } catch {
      /* the client is already gone */
    }
  }
  clients.clear();
}

// fs.watch fires bursts of events; debounce a single broadcast across all
// watchers so DOC_DIR and BRIEF_DIR events collapse into one SSE 'changed'.
const BROADCAST_DEBOUNCE_MS = 150;

// The ceiling on that coalescing, and the reason there has to be one.
//
// Written as a plain trailing debounce this was not a smoothing constant but a
// cliff: every event re-armed it, so while events kept arriving closer together
// than 150 ms, broadcast() was never called AT ALL. Above ~6.7 events/s the SSE
// channel went silent for as long as the source lasted, while /api/board went on
// answering 200 — a board that has stopped telling anyone anything and reports
// nothing wrong (T-0461, measured under a broken watcher at 58319 events/s and
// 0 frames in 5 s).
//
// Whether an ORDINARY source reaches that rate is platform-specific, and the
// answer is yes, by three orders of magnitude, on the platform where it matters.
// Measured 2026-08-27 in a node:20 container on ext4, each operation run from a
// separate process so the board's loop was free (Windows numbers beside them,
// where ReadDirectoryChangesW coalesces and inotify does not):
//
//   400 files written as fast as the fs takes them  800 events, 3180/s, over 251 ms
//                                       (Windows:     2 events, over 323 ms)
//   git checkout dropping 350 briefs                352 events, 8781/s, over  40 ms
//   archive rotation, 350 briefs renamed out        350 events, 4149/s, over  84 ms
//
// So on Linux every one of these re-arms the debounce hundreds of times without
// firing. What saved the board was never the rate — it was that these operations
// END: the run is 40-251 ms long, and 150 ms later the frame goes out. Nothing
// in the code bounded the outage; what bounded it was the accident that the
// sources measured are short.
//
// Hence the population this constant bounds, which is NOT the storm that
// T-0454 removed at its source: it is the DURATION of an ordinary above-rate
// burst in doc/ and doc/brief/ on Linux — 40 ms, 84 ms, 251 ms above. 1000 ms is
// ~4x the longest of them, so every operation this project produces still
// collapses into exactly one frame, unchanged; only a source that outlasts a
// second, which none of them does, gets a frame forced out at all.
//
// Its limit, stated rather than implied: the margin is measured on this
// project's 350 briefs. Those rates put a full second of continuous events at
// roughly 3000-9000 files touched in one operation, so a project an order of
// magnitude larger would see a big checkout split into two frames. That costs
// one extra board read; the alternative it replaces costs every frame from then
// on.
//
// The push half is all this fixes. Under a sustained source the polling half
// does not go silent, it goes uncached: briefEpoch moves per event, so the
// board's ETag changes per event and every conditional GET is answered 200 with
// a full body instead of 304. Correct, and the expensive way round — which is
// why the fix belongs here and not there.
const BROADCAST_MAX_DELAY_MS = 1000;

let timer = null;
let runStartedAt = 0;
function scheduleBroadcast() {
  const now = performance.now();
  if (timer === null) runStartedAt = now;
  else clearTimeout(timer);
  const deadline = runStartedAt + BROADCAST_MAX_DELAY_MS - now;
  timer = setTimeout(fireBroadcast, Math.max(0, Math.min(BROADCAST_DEBOUNCE_MS, deadline)));
}

function fireBroadcast() {
  // Cleared before broadcasting, so the next event opens a new run and gets the
  // full debounce again rather than inheriting a deadline already spent.
  timer = null;
  broadcast();
}

// What a watcher failing actually looks like, measured rather than assumed
// (2026-08-27, Windows 11, node v24.18.0, one second of observation each):
//
//   fs.rm of the watched directory       55475 events, no 'error' ever
//   the same, then mkdir straight back   63845 events, no 'error' ever, and
//                                        fs.existsSync(dir) true throughout
//   fs.rename of the watched directory   nothing, ever again, and no 'error'
//
// So the 'error' event this code used to hang its only handler on never
// arrives here. What arrives is a storm at ~60000 events a second, and from
// its second event the `filename` is the ABSOLUTE path of the watched
// directory itself — the handle reporting the directory rather than an entry
// in it. Ordinary events never look like that: 400 file writes, renames,
// deletes and a subdirectory creation produced relative names and nothing
// else.
//
// Both readings earn their place, and that is measured rather than argued:
// each was removed in turn and each removal broke a different test in
// tests/watcher-supervision.test.js — without the absolute name the doc/ case
// is never noticed, without the existence check the doc/brief/ case is not.
// Neither is decoration for the other.
//
// A false positive here costs one close and one re-attach, which is an event's
// worth of latency; a false negative costs every event from then on. That is
// why the pair errs towards reporting a fault, and why the guard against it
// erring too far is its own test.
//
// What a storm costs if nobody notices: scheduleBroadcast() re-arms its 150 ms
// debounce sixty thousand times a second. That used to mean the board never
// broadcast again while going on answering requests, from a brief epoch that no
// longer moves; since T-0461 the maximum delay above turns it into one frame a
// second instead of none, which is a degradation rather than a silence — but a
// frame a second saying "everything changed" is still a board nobody should
// have to read, so detecting the fault here remains the fix and the ceiling
// remains the net under it.
//
// The third rule, and the one that costs nothing to add (T-0483). The two
// above are read off the EVENT, and after a directory is removed and put
// straight back in one operation — `rm -rf doc && git checkout doc` — the event
// says nothing is wrong: by the time the callback looks, the name is relative
// and the path exists again. Measured on Linux (WSL2 ext4, node v22.23.2), 24
// replacements in one tick: the stale handle went on delivering events in every
// run, and in the runs where nothing was detected it delivered 4 of them and
// then fell silent for ever. So the event is there to be judged; what was
// missing was a question about the DIRECTORY rather than about the event.
//
// `birthtimeNs` is that question, and it is the only field of the four that can
// ask it. Measured by the reviewer of this card, 50 rounds per scenario with an
// fs.watch held throughout, on Windows 11 / node 24 and Linux ext4 / node 22
// and 24: it never moved on a new file, an edited file, a deleted file or a new
// subdirectory, and always moved when the directory was replaced. `ctimeNs` and
// `mtimeNs` move on every edit that adds or removes an entry — 50/50 on Linux,
// 35-40/50 on Windows — so either would report a fault on a board doing nothing
// but its job. `ino` is worse than useless here: inotify does not pin the
// inode, so ext4 hands the just-freed number straight back to the replacement
// (0/300 with a watch held, 300/300 with an open fd), and a rule on it would
// have been silent in exactly the case this card is about.
//
// `{ bigint: true }` is not a preference. Nanosecond timestamps and Windows
// inode numbers both run past Number.MAX_SAFE_INTEGER: read as Numbers, 200
// distinct Windows inodes collapsed to 199 distinct values in a sample of 200.
//
// It costs no extra syscall, because it replaces one: `fs.existsSync` was
// already a stat, and one `fs.statSync` now answers both questions — a throw is
// "gone", a moved birthtime is "replaced".
function watchFault(dir, filename, birthtimeNs) {
  if (filename && path.isAbsolute(String(filename))) {
    return 'the handle reports the directory itself instead of an entry in it';
  }
  let stat;
  try {
    stat = fs.statSync(dir, { bigint: true });
  } catch {
    return 'the directory is gone';
  }
  // Disabled rather than defaulted when there is nothing to compare. Not every
  // filesystem carries a birth time — measured on this machine, a Windows drive
  // seen from WSL through drvfs reports 0 for every directory — and a board
  // that cannot read one must behave exactly as it did before this rule
  // existed. A fault is never reported from a comparison that could not be
  // made.
  if (birthtimeNs && stat.birthtimeNs !== birthtimeNs) {
    // Its own words, because it is its own fault: the directory at this path is
    // not gone, it is somebody else's. A reader told "the directory is gone"
    // about a directory that is plainly there would go looking for the wrong
    // thing.
    return (
      'the directory at this path was created after the watch was opened, so it is not the one ' +
      'this handle is watching'
    );
  }
  return null;
}

// The re-attach schedule, in milliseconds, and its bound.
//
// The bound is what the observed fault costs to recover from: a watched
// directory that goes away and comes back does so inside one operation — a git
// checkout, an archive rotation, `rm -rf doc && git checkout doc` — which
// finishes well inside a second even on this project's 320 briefs. Six
// attempts over 6.3 s is an order of magnitude of margin on that, and short
// enough that the giving-up line is printed while whoever caused it is still
// looking at the terminal.
//
// Bounded rather than endless because a board retrying for ever against a
// directory that is not coming back is a busy board doing nothing. Giving up
// is therefore announced, and loudly: from that moment the board's answers are
// stale and nothing else would say so.
//
// This is not polling. Nothing here reads the directory on a timer to find
// changes; the timer exists only to re-establish a watch after an event said
// the current one is broken, and it stops as soon as one attaches.
// The budget is per incident, not per board: retry() zeroes it on every
// successful re-attach, so a board up for a week meets a hiccup a month with
// six fresh attempts rather than with what earlier ones left over.
const WATCH_RETRY_MS = [100, 200, 400, 800, 1600, 3200];

/**
 * A directory watcher that re-attaches when it breaks, and says so either way.
 *
 * `onReattach` is called after a successful re-attach because the window
 * between the fault and it was blind: whatever changed in there arrived with
 * no event, so the caller has to assume everything did.
 *
 * `announceAttach` says that this supervisor is itself a recovery — the caller
 * watched this directory, lost it, and is building the way back by hand. Only
 * then does a first attach say so; a first attach on a directory this board has
 * never watched is not news (T-0480).
 */
function supervisedWatch(dir, onChange, { onReattach, announceAttach = false } = {}) {
  let handle = null;
  // The birth time of the directory this handle was opened on, or null when
  // there is none to compare against. Null disables the third rule in
  // watchFault(); it never stands for "faulted".
  let birthtimeNs = null;
  let timer = null;
  let attempt = 0;
  let broken = false;
  let closed = false;

  const drop = () => {
    // Cleared first and unconditionally, so a fault can never be judged against
    // the record of a handle that is already gone.
    birthtimeNs = null;
    if (!handle) return;
    try {
      handle.close();
    } catch {
      /* already closed */
    }
    handle = null;
  };

  const attach = () => {
    try {
      handle = fs.watch(dir, { persistent: true }, (event, filename) => {
        const fault = watchFault(dir, filename, birthtimeNs);
        if (fault) fail(fault);
        else onChange(event, filename);
      });
    } catch (e) {
      return e.message;
    }
    // Read AFTER the watch is open, and the order is the whole safety of it. A
    // directory replaced between the stat and the watch would leave the record
    // describing an older directory than the handle — and then every event
    // reports a fault on a healthy board, for ever. Replaced between the watch
    // and the stat, the record describes a newer one, and the rule simply stays
    // quiet: the same blindness as before this rule existed, which is the side
    // to be wrong on.
    try {
      birthtimeNs = fs.statSync(dir, { bigint: true }).birthtimeNs || null;
    } catch {
      // The directory went away in that gap. The watch is real and its own next
      // event will say so; the rule is left disabled rather than armed from a
      // guess.
      birthtimeNs = null;
    }
    // The 'error' event still gets a handler: the storm above is what Windows
    // does, while inotify does report queue overflow and a removed watch as
    // one. An unhandled 'error' on an EventEmitter throws, so leaving this off
    // was also how a watcher took the whole request handler's crash path.
    handle.on('error', (e) => fail(`${e.code || 'error'}: ${e.message}`));
    return null;
  };

  const schedule = (reason) => {
    if (attempt >= WATCH_RETRY_MS.length) {
      const total = WATCH_RETRY_MS.reduce((a, b) => a + b, 0) / 1000;
      console.error(
        `WARNING: briefboard gave up re-attaching the watcher on ${dir} after ` +
          `${WATCH_RETRY_MS.length} attempts over ${total}s (${reason}). Changes there ` +
          'are no longer noticed: this board goes on answering, and its answers stop ' +
          'changing. Restart it.'
      );
      return;
    }
    const wait = WATCH_RETRY_MS[attempt++];
    console.error(
      `briefboard: the watcher on ${dir} stopped working (${reason}); re-attaching in ` +
        `${wait}ms (attempt ${attempt} of ${WATCH_RETRY_MS.length}).`
    );
    timer = setTimeout(retry, wait);
    timer.unref();
  };

  const retry = () => {
    timer = null;
    if (closed) return;
    const failure = attach();
    if (failure) {
      schedule(failure);
      return;
    }
    broken = false;
    console.error(
      `briefboard: the watcher on ${dir} is attached again (attempt ${attempt} of ` +
        `${WATCH_RETRY_MS.length}).`
    );
    attempt = 0;
    if (onReattach) onReattach();
  };

  // One storm produces one response: the handle is closed on the first bad
  // event, but callbacks already queued behind it still arrive.
  const fail = (reason) => {
    if (closed || broken) return;
    broken = true;
    drop();
    schedule(reason);
  };

  const initial = attach();
  if (initial) {
    // Never attached, which is a different thing from attached and then broken,
    // and the retry schedule is only for the second. The schedule is sized for
    // a directory that goes away and comes back inside one operation; a
    // directory that is not there when the board starts is the "not created
    // yet" case, where six attempts over 6.3 s neither create it nor tell the
    // reader anything the first line did not. Running the board from the wrong
    // directory is the ordinary way to arrive here, and it used to print six
    // lines saying a watcher had "stopped working" about a directory that had
    // never existed.
    console.error(
      `WARNING: briefboard cannot watch ${dir} (${initial}). Changes there will not be ` +
        'noticed: this board answers from what it read at start-up until it is restarted.'
    );
  } else if (announceAttach) {
    // The retry ladder's wording, unchanged: it is the same news, and the
    // phrase is what tests/watcher-supervision.test.js matches on. Only the
    // parenthesis differs, because there is no attempt to count — this way back
    // was not scheduled, it was waited for.
    console.error(`briefboard: the watcher on ${dir} is attached again (the directory came back).`);
  }

  return {
    /** False only once the retries are spent, which is when a caller may replace it. */
    alive: () => Boolean(handle) || Boolean(timer),
    close: () => {
      closed = true;
      clearTimeout(timer);
      timer = null;
      drop();
    },
    /**
     * The watch is gone and the CALLER, not the retry ladder, owns the way
     * back — it knows from outside that the directory has been removed and
     * will attach a fresh supervisor when it returns.
     *
     * Tears down exactly as close() does, and says so. Silently destroying a
     * supervisor in the middle of the recovery it had just announced is what
     * left the reader with a `stopped working` and nothing after it, on every
     * Linux run and on a loaded Windows one (T-0480).
     */
    lost: (reason) => {
      // Not twice for one incident: a fault that got here first has already
      // printed this line and armed the retry that the teardown below cancels.
      // The announcement that follows is then the lazy re-attach's, not this
      // one's.
      const announce = !closed && !broken;
      closed = true;
      clearTimeout(timer);
      timer = null;
      drop();
      // No numbered attempt and no promise of one: nothing is scheduled here.
      if (announce) {
        console.error(
          `briefboard: the watcher on ${dir} stopped working (${reason}); it will be ` +
            'attached again when the directory comes back.'
        );
      }
    },
  };
}

// fs.watch is not reliably recursive across platforms, so watching DOC_DIR does
// not catch changes inside doc/brief/ — and that directory may not exist yet
// (a fresh project gets its first brief at runtime). Hence a second watcher,
// attached lazily and re-attached if the directory is removed and recreated.
let briefWatcher = null;

// Whether this board has had a watch on doc/brief/ and lost it. It is what
// tells the two supervisors this directory can get apart: the one built after a
// loss is a recovery and announces itself, while the first one on a project
// whose first brief has not been written yet is not, and stays silent. Without
// the distinction the board either says nothing about a watch it promised to
// get back (T-0480) or greets every fresh project with a re-attach it never
// lost.
let briefWatchLost = false;

// Bumped on every event in doc/brief/, and folded into the board's ETag and
// cache key below.
//
// It is there because a card's payload stopped depending on doc/backlog.md
// alone when the review marker arrived (T-0419): how much of a card's criteria
// its record covers, and which of its rows went stale, are read out of the
// brief files. The cache is keyed on the backlog's mtime+size, so without this
// an edited criterion changed nothing the board could see - the marker would go
// on saying "9 reviewed" about rows the edit had just made stale, and a
// conditional GET would be answered 304 with the same stale count. That is
// precisely the reading the hash in a row exists to prevent.
//
// A counter rather than a stat over the directory: the alternative is a readdir
// plus a stat per brief on every /api/board request and every broadcast, which
// is 17 ms for this project's 320 briefs (measured 2026-08-26) against 6 ms to
// read the whole backlog - paid on the path whose entire purpose is to answer
// without reading anything.
let briefEpoch = 0;

function onBriefEvent() {
  briefEpoch++;
  scheduleBroadcast();
}

function ensureBriefWatch() {
  const exists = fs.existsSync(BRIEF_DIR);
  if (briefWatcher && !exists) {
    // lost(), not close(): this runs on a doc/ event, which for a removed
    // doc/brief/ arrives while that watcher's own fault handling is in flight —
    // close() cancelled the retry it had just promised, so the `is attached
    // again` the board owed the reader became impossible (T-0480).
    briefWatcher.lost('the directory is gone');
    briefWatcher = null;
    briefWatchLost = true;
    briefEpoch++;
    return;
  }
  if (!exists) return;
  // A recovery already in flight is left alone; only a supervisor that has
  // spent its retries is replaced. That is the second way back this watcher
  // has and doc/ does not — a fresh project may not get its first brief for
  // hours, so lazy attachment on a doc/ event stays the mechanism for "not
  // created yet", and the retry schedule is only for "attached, then broke".
  if (briefWatcher && briefWatcher.alive()) return;
  // A supervisor that has spent its retries is replaced silently and does not
  // set the flag: announcing a re-attach after the board has said it gave up
  // would contradict the one product fact waitForReattach rests on (T-0475).
  if (briefWatcher) briefWatcher.close();
  briefWatcher = supervisedWatch(BRIEF_DIR, onBriefEvent, {
    onReattach: onBriefEvent,
    announceAttach: briefWatchLost,
  });
  briefWatchLost = false;
  // The directory appeared, so every brief in it is new to this board.
  briefEpoch++;
}

// A doc/ event may be the first appearance of doc/brief/, so reconcile that
// watcher before broadcasting.
function onDocEvent() {
  ensureBriefWatch();
  scheduleBroadcast();
}

// ---------- helpers ----------
function json(res, code, data, headers) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(data));
}

// How much later a client is told to retry after losing the race for the backlog
// lock. A real write holds it for single-digit milliseconds, so one second is
// already generous; the header exists to say "this is contention", not to pace
// a queue.
const LOCK_RETRY_AFTER_S = '1';

// The one place that turns a thrown error into an HTTP answer, shared by every
// writing endpoint (a copy per handler is how the 503 below was missing from two
// of the three in the first place, T-0081).
//
// A lock-acquire timeout is "busy, retry", not "the server is broken": 500 makes
// the board and the user treat routine contention as a fault. Anything without
// its own httpStatus tag is still a genuine 500.
//
// `e.reason` rides along when the thrower set one (T-0323). It is the same
// machine-readable class /done and /remove-worktree have always answered with,
// and it exists so a client never has to tell two refusals apart by reading the
// English beside it: `tools/task.mjs start` used to match /unfinished
// dependencies/ against this very message, so rewording a sentence in this file
// silently changed a caller's exit code. The message stays exactly as it was —
// the field is added BESIDE it, never instead of it, so every existing client
// keeps working and a person still gets a sentence.
function failRequest(res, e) {
  if (e.httpStatus) {
    json(res, e.httpStatus, e.reason ? { error: e.message, reason: e.reason } : { error: e.message });
    return;
  }
  if (e.code === LOCK_TIMEOUT_CODE) {
    json(
      res,
      503,
      { error: 'doc/backlog.md is busy (another writer holds the lock); retry' },
      { 'Retry-After': LOCK_RETRY_AFTER_S }
    );
    return;
  }
  console.error('unexpected request failure:', e);
  json(res, 500, { error: UNHANDLED_THROW_ANSWER });
}

// ---------- UI HTML cache ----------
// statSync is cheap and always reflects the current file, so keeping the bytes
// in memory keyed on mtime saves the read without ever serving stale content.
// The policy is computed here rather than at the response, because it is derived
// from these very bytes: its script and style sources are the hashes of the
// page's own inline blocks (server/csp.js), so it goes stale exactly when the
// body does and is refreshed by the same mtime check (T-0399).
let uiCache = { mtimeMs: -1, body: null, csp: null };
function readUiHtml() {
  const { mtimeMs } = fs.statSync(UI_HTML);
  if (uiCache.body === null || mtimeMs !== uiCache.mtimeMs) {
    const body = fs.readFileSync(UI_HTML);
    uiCache = { mtimeMs, body, csp: contentSecurityPolicy(body.toString('utf8')) };
  }
  return uiCache;
}

// ---------- /api/board state, versions and deltas (T-0160) ----------
// Keyed on the backlog's mtime+size, so an unchanged file reuses the serialized
// JSON and any change invalidates the entry (no stale board).
//
// `byId` keeps each task's own serialized JSON. That is what makes a change
// diffable — the SSE frame then names the tasks that differ instead of telling
// every open board to pull the whole list back (4.3 MB per status change,
// measured on 978 tasks). The strings are reused for both answers, so the diff
// costs no extra serialization.
//
// One function computes both, so the version /api/board hands out and the
// version a delta is built against can never disagree.
let board = { key: null, version: 0, byId: new Map(), json: null };
// Ids that changed since the last frame went out. A frame may span several
// versions (a request can refresh the board before the watcher fires), which is
// why the payload carries `base` — the version it applies to.
let pendingIds = new Set();
let sentVersion = 0;
// Past this many changed tasks the frame is the size of the board it replaces,
// so it says "reload" instead — the path that is correct anyway.
const MAX_DELTA_TASKS = 50;

// Both files, because both are shown: an archive that changed (or appeared, or
// went away) has to invalidate the cached JSON and the ETag exactly like the
// backlog does. Throws when the backlog itself is unreadable - the archive
// merely being absent is the normal state of a project that never archived.
function boardStats() {
  let archive = null;
  try {
    archive = fs.statSync(ARCHIVE);
  } catch {
    /* no archive */
  }
  return { stat: fs.statSync(BACKLOG), archive };
}

function boardEtag({ stat, archive }) {
  return `W/"${stat.mtimeMs}-${stat.size}-${archive ? `${archive.mtimeMs}-${archive.size}` : 'none'}-b${briefEpoch}"`;
}

// `blockedBy` (unfinished prerequisites, T-0087) is resolved here, not in the
// browser: the board must not build the dependency graph itself, and the same
// value gates a server-side start. `awaitingAnswer` (T-0083) is derived here for
// the same reason - the file is read on this side, and the board should not have
// to parse markdown to learn one boolean.
//
// Both files (T-0156), archived first: those tasks are the older ones and stood
// first in the backlog before they were moved, so the Done and Cancelled columns
// read exactly as they did. An id that is in both files - what an interrupted
// archive run leaves behind - is shown once, taken from the live backlog, which
// is the copy every command still writes to; `validate` reports the duplicate.
// What a card's review record (T-0384) says about its criteria, as numbers, for
// the marker the board draws on a card in Review (T-0419).
//
// Numbers and nothing else, and that is the design: the board draws the ABSENCE
// - how many criteria carry no row, how many rows went stale under a brief
// edited after they were written, how many verdicts rest on no evidence at all.
// It never draws a verdict. "3 of 9 reviewed" tells a reviewer whether to look;
// a tick tells them to stop looking, which is the opposite of what the record is
// for.
//
// Derived on this side for `blockedBy`'s reason and one more: the criteria live
// in doc/brief/*.md, which the page cannot read, and telling a stale row from a
// current one is a sha256 over the criterion's text, which a page served over
// plain http has no synchronous way to compute at all.
//
// `briefsUnread` is the fail-closed half. A brief with no file, or one this
// version finds no criteria in, is COUNTED - never folded into the totals as
// zero criteria, because 0 of 0 reads as a fully reviewed card, and that is the
// one wrong answer nobody looking at the marker could detect. The CLI refuses
// the same reading for the same reason.
function reviewSummary(task) {
  const records = parseReviewRecords(task.description);
  const summary = {
    records: records.length,
    rows: records.reduce((n, r) => n + r.rows.length, 0),
    // Fenced blocks under a record heading that this version cannot parse.
    unreadable: records.reduce((n, r) => n + r.unreadable, 0),
    criteria: 0,
    covered: 0,
    stale: 0,
    uncovered: 0,
    unevidenced: 0,
    briefsUnread: 0,
    // Rows this card's briefs have no criterion for any more, either because a
    // brief was shortened or because the number was never one it had. Counted
    // for `unreadable`'s reason: a row that addresses nothing is not a row that
    // is not there.
    unattached: 0,
  };
  const linked = new Set(task.briefs);
  for (const record of records) {
    for (const row of record.rows) {
      if (!linked.has(row.brief)) summary.unattached++;
    }
  }
  for (const briefId of task.briefs) {
    let criteria = [];
    try {
      const file = findBriefFile(BRIEF_DIR, briefId);
      criteria = file ? extractCriteria(fs.readFileSync(file, 'utf8')) : [];
    } catch {
      // The file went away between the lookup and the read, or is unreadable.
      // A board must not fall over because a brief did.
      criteria = [];
    }
    if (criteria.length === 0) {
      summary.briefsUnread++;
      continue;
    }
    const coverage = reviewCoverage(records, criteria, briefId);
    summary.criteria += coverage.criteria;
    summary.covered += coverage.covered;
    summary.stale += coverage.stale.length;
    summary.uncovered += coverage.uncovered.length;
    summary.unevidenced += coverage.unevidenced.length;
    summary.unattached += coverage.unattached;
  }
  return summary;
}

function boardTasks(text) {
  const merged = new Map();
  for (const t of readArchivedTasks(BACKLOG)) merged.set(t.id, t);
  for (const t of parseBacklog(text)) merged.set(t.id, t);
  const tasks = [...merged.values()];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return tasks.map((t) => {
    const entry = {
      ...t,
      blockedBy: blockingDependencies(t, byId),
      awaitingAnswer: awaitsAnswer(t),
    };
    // Only above 1 (T-0343). Round 1 is every task that was never sent back, so
    // stamping it on all of them would put a number on every card in the project
    // to say "nothing happened" — and a card that never went back to review has
    // to look exactly as it did before this field existed. Absent means one.
    const round = reworkRound(t);
    if (round > 1) entry.round = round;
    // Only in `review`, which is both where the marker is drawn and what bounds
    // the work: this runs for every task on every rebuild, and reading the
    // briefs of a thousand closed cards to draw nothing on any of them would be
    // paid on every single change to the backlog.
    if (t.status === 'review') entry.review = reviewSummary(t);
    return entry;
  });
}
// Changing role presets invalidates the board metadata. The two session
// kinds are reported apart because the board's drop
// confirmation has to say whether an agent will actually be started (T-0084).
function boardMeta() {
  return {
    sessions: {
      enabled: sessionRunner.enabled,
      worker: sessionRunner.workerEnabled,
      // The review action exists on the board only when a command backs it: it
      // starts a session and nothing else, so with no template there is nothing
      // left for the button to do (T-0122).
      orchestrator: sessionRunner.orchestratorEnabled,
      // What the user declared, in declaration order (first = default), so the
      // board can offer exactly those and nothing else. Empty = the feature is
      // not configured and the UI shows no control at all.
      profiles: sessionRunner.profiles,
      // The other half of the same feature: which command templates contain
      // {profile} at all. Declared profiles alone give the board a control whose
      // choice has nowhere to go (T-0121).
      profileUsedBy: sessionRunner.profileUsedBy,
    },
    project: { name: PROJECT_NAME },
  };
}
function boardMetaJson() {
  return JSON.stringify(boardMeta());
}

// The answer for a board whose backlog cannot be read (T-0247). The meta rides
// along with it because none of it comes from that file: the project name in
// particular is read at start-up, and dropping it made the header of a board
// with no backlog lose the one word that says WHICH project is being looked at.
function missingBacklogBody() {
  return { tasks: [], error: 'doc/backlog.md not found', ...boardMeta() };
}

// Re-reads the backlog when its mtime+size changed and records which tasks now
// differ. The comparison is on the serialized task, so a change that only shows
// in a derived field is caught too: closing a prerequisite frees `blockedBy` on
// tasks the edit never touched.
//
// The very first read only establishes the baseline. A client cannot have
// missed what happened before the server knew anything — and one that read
// /api/board while the backlog was unreadable got no version at all, so no
// delta will apply to it.
function refreshBoard(stats) {
  const key = boardEtag(stats);
  if (board.json !== null && key === board.key) return board;
  const baseline = board.key === null;
  const byId = new Map();
  for (const task of boardTasks(fs.readFileSync(BACKLOG, 'utf8'))) {
    byId.set(task.id, JSON.stringify(task));
  }
  let changed = 0;
  if (!baseline) {
    for (const [id, taskJson] of byId) {
      if (board.byId.get(id) !== taskJson) {
        pendingIds.add(id);
        changed++;
      }
    }
    for (const id of board.byId.keys()) {
      if (!byId.has(id)) {
        pendingIds.add(id);
        changed++;
      }
    }
  }
  const version = changed ? board.version + 1 : board.version;
  // Hand-assembled so the per-task strings above are reused verbatim instead of
  // the whole board being serialized a second time.
  board = {
    key,
    version,
    byId,
    json: `{"version":${version},"tasks":[${[...byId.values()].join(',')}],${boardMetaJson().slice(1)}`,
  };
  return board;
}

// The frame body: what changed between the last one sent and now. `v` is absent
// only when the backlog could not be read — no client holds that version, so
// every one of them reloads.
function boardDeltaJson() {
  const base = sentVersion;
  sentVersion = board.version;
  const ids = [...pendingIds];
  pendingIds.clear();
  if (ids.length > MAX_DELTA_TASKS) return `{"base":${base},"v":${board.version},"full":true}`;
  const changed = [];
  const removed = [];
  for (const id of ids) {
    const taskJson = board.byId.get(id);
    if (taskJson === undefined) removed.push(id);
    else changed.push(taskJson);
  }
  return `{"base":${base},"v":${board.version},"tasks":[${changed.join(',')}],"removed":${JSON.stringify(removed)}}`;
}

// What sameOrigin() below compares against, and the reason it can be trusted.
//
// `Host` is chosen by whoever sends the request, so "Origin equals Host" proves
// nothing on its own: a page on evil.com with a short TTL re-points its own name
// at 127.0.0.1, the browser then sends Host: evil.com and Origin: http://evil.com
// — equal — and every endpoint was open, including the one that starts an agent
// session (T-0226, DNS rebinding). Binding to loopback does not help: the
// request comes from the victim's own machine.
//
// So the name is compared with what the board IS. The only trustworthy source
// for that is server.address(): after T-0139 the port may have been chosen by
// the kernel, so nothing may assume 4571.
const HOST_HEADER_RE = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/i;
const HTTP_DEFAULT_PORT = 80;

function hostAllowed(req) {
  // A public bind is reachable by name from the network already, and says so at
  // start-up: there is no set of names to check against, and pretending to one
  // would be a guard in name only. Sessions are refused under it for that same
  // reason (compileTemplate).
  if (!isLoopbackHost(HOST)) return true;
  const raw = req.headers.host;
  if (typeof raw !== 'string') return false; // HTTP/1.1 mandates Host
  const value = raw.trim().toLowerCase();
  const m = value.match(HOST_HEADER_RE);
  if (!m) return false;
  const name = m[1].startsWith('[') ? m[1].slice(1, -1) : m[1];
  // A declared name matches on the name alone: what a proxy puts in the port is
  // the proxy's business, and the name is the half a rebinding attacker cannot
  // produce.
  if (ALLOWED_HOSTS.includes(name) || ALLOWED_HOSTS.includes(value)) return true;
  if (name !== 'localhost' && !isLoopbackAddress(name)) return false;
  const addr = server.address();
  if (!addr) return false;
  return (m[2] ? Number(m[2]) : HTTP_DEFAULT_PORT) === addr.port;
}

// CSRF guard for every writing endpoint. A cross-site form POST triggers no
// preflight, so without this check any site open in the user's browser could
// rewrite the backlog. The scheme is intentionally not compared (it can differ
// behind a reverse proxy; for CSRF the host is what matters). Non-browser
// clients (curl, the CLI, the tests) send no Origin/Referer and are allowed
// through — a cross-site browser POST always carries an Origin.
function sameOrigin(req) {
  const host = req.headers.host;
  if (!host) return false; // HTTP/1.1 mandates Host; be strict for writes
  const origin = req.headers.origin;
  if (origin) {
    try {
      return new URL(origin).host === host;
    } catch {
      return false; // unparseable Origin → reject
    }
  }
  const referer = req.headers.referer;
  if (referer) {
    try {
      return new URL(referer).host === host;
    } catch {
      return false; // unparseable Referer → reject
    }
  }
  return true; // neither header → non-browser client, allow
}

// A cross-site HTML <form> cannot send application/json, so requiring that type
// (when the client declares one at all) is a cheap second CSRF barrier on top of
// sameOrigin(). Answers 415 and returns false when the check fails.
function jsonContentType(res, req) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type && type !== 'application/json') {
    json(res, 415, { error: 'Content-Type must be application/json' });
    return false;
  }
  return true;
}

function storageSnapshot() {
  const data = { ...storage.snapshot(), history: storageHistory.snapshot() };
  const cleanup = storageCleanup.view(data);
  return cleanup.enabled || cleanup.hints.length ? { ...data, cleanup: { available: true, ...cleanup } } : data;
}

function storageCleanupRequest(req, res, route, body, headers) {
  const keys = Object.keys(body);
  if (route === '/api/storage/cleanup/preview' && !keys.length) {
    storageCleanup.preview();
    json(res, 200, storageSnapshot(), headers);
    return;
  }
  let operation;
  if (route === '/api/storage/cleanup/run' && keys.length === 1 &&
      typeof body.planId === 'string' && CLEANUP_TOKEN.test(body.planId)) {
    operation = storageCleanup.execute(body.planId);
  } else if (route === '/api/storage/cleanup/policy' && keys.length === 2 &&
             typeof body.automatic === 'boolean' && validCleanupDays(body.days)) {
    operation = storageCleanup.setPolicy(body);
  } else {
    json(res, 400, { error: 'invalid cleanup request' }, headers);
    return;
  }
  operation.then(ok => {
    json(res, ok ? 200 : 409, storageSnapshot(), headers);
  }).catch(error => answerUnhandledThrow(req, res, error));
}

function ownerStorageRequest(req) {
  const value = typeof req.headers.host === 'string' ? req.headers.host.match(HOST_HEADER_RE) : null;
  const name = value?.[1].replace(/^\[|\]$/g, '').toLowerCase();
  const proxy = Object.keys(req.headers).some(key => key === 'forwarded' || key === 'via' || key === 'x-real-ip' || key.startsWith('x-forwarded-'));
  return isLoopbackHost(HOST) && isLoopbackRemote(req) && isLoopbackHost(name) && !proxy &&
    (value[2] ? Number(value[2]) : HTTP_DEFAULT_PORT) === server.address()?.port &&
    sameOrigin(req) && !['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']);
}

function agentRequest(req, res, url) {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  const problem = (code, error) => json(res, code, { error }, headers);
  if (!ownerStorageRequest(req)) return problem(403, 'local');
  if (url.search) return problem(400, 'invalid');
  if (req.method === 'GET') {
    require('./insights').getEnrollment(PROJECT).then(Boolean, () => null).then(enrolled => {
      json(res, 200, { ...agentCenter.snapshot(), enrolled }, headers);
    }).catch(() => problem(409, 'settings'));
    return;
  }
  if (req.method !== 'POST') return problem(405, 'invalid');
  if (req.headers.origin !== 'http://' + req.headers.host ||
      req.headers['x-briefboard-action'] !== 'agent-presets') return problem(403, 'local');
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return problem(415, 'invalid');
  readJsonBody(req, (err, body) => {
    if (err) return problem(err.httpStatus || 400, 'invalid');
    agentCenter.update(body).then(error => {
      if (error) return problem(error === 'readOnly' ? 403 : error === 'invalid' ? 400 : 409, error);
      // A metadata-only update needs a fresh snapshot in all tabs. A task
      // delta with the old version would be ignored by an up-to-date client.
      briefEpoch++;
      for (const client of clients) client.write('data: changed\n\n');
      json(res, 200, { ok: true }, headers);
    }).catch(() => problem(409, 'settings'));
  });
}

function consentRequest(req, res, url) {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  const problem = (code, error) => json(res, code, { error }, headers);
  if (!ownerStorageRequest(req)) return problem(403, 'local');
  if (url.search) return problem(400, 'invalid');
  const { consentView, saveConsent } = require('./insights-consent');
  const respond = promise => promise.then(view => json(res, 200, view, headers))
    .catch(() => problem(409, 'consent-unavailable'));
  if (req.method === 'GET') return respond(consentView(PROJECT));
  if (req.method !== 'POST') return problem(405, 'invalid');
  if (req.headers.origin !== 'http://' + req.headers.host ||
      req.headers['x-briefboard-action'] !== 'insights-consent') return problem(403, 'local');
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return problem(415, 'invalid');
  readJsonBody(req, (err, body) => {
    if (err) return problem(err.httpStatus || 400, 'invalid');
    respond(saveConsent(PROJECT, body));
  });
}

function insightsRequest(req, res, url) {
  const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
  if (!ownerStorageRequest(req)) {
    json(res, 403, { error: 'insights-owner-local-only' }, headers);
    return;
  }
  if (req.method !== 'GET') {
    json(res, 405, { error: 'method-not-allowed' }, { ...headers, Allow: 'GET' });
    return;
  }
  void insightsResponse(url, { projectRoot: PROJECT, projectName: PROJECT_NAME }).then(({ status, body, filename, collector }) => {
    if (filename) headers['Content-Disposition'] = 'attachment; filename="' + filename + '"';
    if (typeof body === 'string') {
      res.writeHead(status, {
        ...headers, 'Content-Type': 'text/csv; charset=utf-8',
        'X-BriefBoard-Insights-Partial': String(collector.truncated || collector.collectorError ||
          collector.malformed > 0 || collector.dropped > 0 || collector.uncommitted > 0),
      });
      res.end(body);
    } else {
      json(res, status, body, headers);
    }
  }).catch(() => json(res, 503, { error: 'insights-unavailable' }, headers));
}

function refreshStoragePolicy() {
  return storagePolicy.reload().then(() => storageHistory.setThresholds(storagePolicy.effective()));
}

function storagePolicyView(policy = storagePolicy.view()) {
  const scan = storage.snapshot();
  const measured = scan.latest?.complete && Date.now() - Date.parse(scan.latest.finishedAt) <= scan.staleAfterMs
    ? scan.latest.projects : [];
  const roots = new Map(storage.policyScopes().map(row => [storageScopeKey(row.root), row.id]));
  return { ...policy, projects: policy.projects.map(row => ({ ...row,
    observedBytes: measured.find(project => project.id === roots.get(row.key))?.logicalBytes ?? null })),
    refusal: storageAdmission.view() };
}

async function storagePolicyRequest(req, res, route, body, headers) {
  try {
    if (route === '/api/storage/override') {
      await refreshStoragePolicy();
      if (Object.keys(body).length !== 1 || typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.id)) {
        json(res, 400, { reason: 'storage-policy-invalid' }, headers);
      } else if (!storageAdmission.authorize(body.id)) json(res, 409, { reason: 'storage-override-expired' }, headers);
      else json(res, 200, storagePolicyView(), headers);
      return;
    }
    const reset = route === '/api/storage/settings/reset';
    if (Object.keys(body).length !== (reset ? 2 : 3) || !Object.hasOwn(body, 'scope') ||
        !Object.hasOwn(body, 'revision') || (!reset && (!Object.hasOwn(body, 'values') || body.values === null))) {
      json(res, 400, { reason: 'storage-policy-invalid' }, headers);
      return;
    }
    const preview = route === '/api/storage/settings/preview';
    const next = await storagePolicy.change({ ...body, values: reset ? null : body.values }, preview);
    if (!preview) storageHistory.setThresholds(storagePolicy.effective());
    json(res, 200, storagePolicyView(next), headers);
  } catch (error) {
    if (!error.policyCode) return answerUnhandledThrow(req, res, error);
    json(res, error.policyCode === 'storage-policy-invalid' ? 400 : 409,
      { reason: error.policyCode, ...(error.policyDetail ? { detail: error.policyDetail } : {}) }, headers);
  }
}

function storageRequest(req, res, route) {
  const headers = { 'Cache-Control': 'no-store' };
  if (!ownerStorageRequest(req)) {
    json(res, 403, { error: 'storage is available only on the direct local board' }, headers);
    return;
  }
  if (req.url !== route) {
    json(res, 400, { error: 'storage accepts no URL parameters' }, headers);
    return;
  }
  const alerts = route === '/api/storage/alerts';
  const settings = route === '/api/storage/settings';
  const read = route === '/api/storage' || alerts || settings;
  const method = read ? 'GET' : 'POST';
  if (req.method !== method) {
    json(res, 405, { error: 'method not allowed' }, { ...headers, Allow: method });
    return;
  }
  if (read) {
    if (settings) {
      refreshStoragePolicy().then(() => json(res, 200, storagePolicyView(), headers))
        .catch(error => answerUnhandledThrow(req, res, error));
      return;
    }
    // Direct local view requests initialize the cache. With no configured roots
    // this is capacity observation only. Configured jobs already start after bind.
    storage.start();
    json(res, 200, alerts ? { alerts: storageHistory.alerts() } : storageSnapshot(), headers);
    return;
  }
  if (!jsonContentType(res, req)) return;
  readJsonBody(req, (err, body) => {
    if (err) {
      json(res, err.httpStatus || 400, { error: 'invalid storage request' }, headers);
      return;
    }
    if (CLEANUP_ROUTES.has(route)) {
      storageCleanupRequest(req, res, route, body, headers);
      return;
    }
    if (STORAGE_POLICY_ROUTES.has(route)) {
      void storagePolicyRequest(req, res, route, body, headers);
      return;
    }
    if (Object.keys(body).length) {
      json(res, 400, { error: 'storage accepts no request fields' }, headers);
      return;
    }
    const changed = route === '/api/storage/refresh' ? storage.refresh() : storage.cancel();
    json(res, changed ? 202 : 200, storageSnapshot(), headers);
  });
}

// Shared body of the narrow writing endpoints below. Callers pass the source
// statuses they accept and a `mutate(task, tasks)` doing their one hard-coded
// edit, so this stays "run one specific write safely" and never becomes "set
// whatever status the client asked for". `tasks` is the whole parsed backlog,
// for a precondition that has to look past the task itself (the dependency gate
// of /start). `mutate` need not change the status at all — /answer only appends
// to the description and leaves the task where it stands.
//
// The read, the precondition check and the write happen inside a single
// updateBacklog() lock, so a concurrent CLI/second-request write can't be lost
// (doc/brief/T-0046-01-backlog-write-lock.md). Precondition failures throw out
// of `mutate` with an httpStatus tag, leaving the file untouched.
//
// `after` runs once the transition is written and its result is merged into the
// 200 payload. It is deliberately NOT transactional with the write: the
// transition already happened and stands on its own, so a failure there is
// reported in the payload, never by undoing the write or answering with an error.
// /start is the one caller that compensates for its own write when the dispatch
// never reached a session (T-0325) — a second, conditional write it makes itself
// inside its `after`, never something this helper does for anybody.
function applyNarrowWrite(req, res, id, allowedFrom, conflictMessage, mutate, after) {
  let result;
  try {
    result = updateBacklog(BACKLOG, (tasks) => {
      const task = tasks.find((t) => t.id === id);
      if (!task) {
        const e = new Error(`${id} not found`);
        e.httpStatus = 404;
        // The two classes every endpoint routed through here can refuse with,
        // named rather than left to the caller's reading of the message (T-0323).
        // They are the CLI's own exit-code names (BOARD_EXITS in
        // server/boardstatus.js), not a second vocabulary invented here: a new
        // spelling for a class that already has one is worse than no field.
        e.reason = 'no-task';
        throw e;
      }
      if (!allowedFrom.includes(task.status)) {
        const e = new Error(conflictMessage);
        e.httpStatus = 409;
        e.reason = 'bad-status';
        throw e;
      }
      return mutate(task, tasks);
    });
  } catch (e) {
    failRequest(res, e);
    return;
  }
  if (!after) {
    json(res, 200, result);
    return;
  }
  Promise.resolve()
    .then(() => after(result))
    .then((extra) => json(res, 200, { ...result, ...extra }))
    .catch((e) => {
      if (res.writableEnded || res.headersSent) {
        answerUnhandledThrow(req, res, e);
        return;
      }
      console.error(`post-write step for ${id} failed: ${e?.message ?? String(e)}`);
      json(res, 200, result);
    })
    .catch((e) => answerUnhandledThrow(req, res, e));
}

// NOT a generic "set status" endpoint — see doc/brief/T-0017-01-drag-cancel.md.
// The client's own check is UX only; the precondition check here is the real one.
function handleCancelTask(req, res, id) {
  applyNarrowWrite(
    req,
    res,
    id,
    ['backlog', 'open'],
    'task is not in backlog/open, it cannot be cancelled from the UI',
    (task) => {
      task.status = 'cancelled';
      task.closed = nowStamp();
      return { ok: true, id, status: task.status, closed: task.closed };
    }
  );
}

// Driven by dragging a card from Backlog into Open (T-0075). As narrow as the
// cancel endpoint. `closed` is deliberately left untouched: it is only ever set
// for the closing statuses (done/cancelled), and `open` is not one of them.
//
// An agent session may follow the transition (T-0076), if one is configured. If
// it cannot start, the task simply stays in `open` waiting for a human: still a
// 200, with `session` saying what happened.
//
// It follows only a task that has no briefs (T-0141). A task that already has one
// has been briefed before — it was put back down and is coming up again — and
// paying an agent to write a second brief over the first is not what the drop
// asked for. The answer says `briefed` rather than pretending a session ran, and
// starting one anyway stays available as /briefing below, because a brief can go
// stale and only a human can say that it has.
function handleOpenTask(req, res, id) {
  let briefed = false;
  applyNarrowWrite(
    req,
    res,
    id,
    ['backlog'],
    'task is not in backlog, it cannot be moved to open from the UI',
    (task) => {
      task.status = 'open';
      briefed = task.briefs.length > 0;
      // The profile comes from the file the server just read, never from the
      // request: a session's command line stays out of a caller's reach.
      return { ok: true, id, status: task.status, profile: task.profile };
    },
    async (written) => ({
      session: briefed ? 'briefed' : (await startSessionFor(id, { profile: written.profile })).session,
    })
  );
}

// The way back (T-0141): the card was pulled into Open by mistake, or the answer
// is "not now". Before this the only route out of `open` that a board offered was
// `cancelled`, which is terminal — so shelving a task meant burying it.
//
// It writes one field. `closed` is untouched for the same reason /open leaves it
// alone: it belongs to the closing statuses and neither end of this move is one.
// Nothing in the description is rewritten either, so the questions and answers
// already there stay in the order they were written (T-0114); the "needs answer"
// marker goes out by itself, because `backlog` is not one of ANSWER_STATUSES.
function handleReturnToBacklog(req, res, id) {
  applyNarrowWrite(
    req,
    res,
    id,
    ['open'],
    'task is not in open, it cannot be put back into the backlog from the UI',
    (task) => {
      task.status = 'backlog';
      return { ok: true, id, status: task.status };
    },
    // A briefing session still running is writing into a task that has just left
    // the status it was started for, so it is stopped — through the one stop path
    // there is (T-0077), whose bookkeeping is the child's own exit handler, and
    // never through a second one. After the write, not before: a refused
    // transition must not cost a running session, and a kill that finds nothing
    // is reported, never allowed to undo the transition.
    async () => {
      const stopped = sessionRunner.stopSession(id);
      return { session: stopped.stopped ? 'stopped' : stopped.reason };
    }
  );
}

// Driven by dragging a card from Ready into In Progress (T-0084).
//
// The dependency gate is the CLI's rule, applied by the CLI's own
// blockingDependencies(): a task whose prerequisites are unfinished cannot be
// started at all. There is deliberately no `--force` counterpart here — the
// override stays in the CLI, where it warns loudly, so the board can never
// silently begin blocked work.
//
// The session that follows is the worker one, isolated in its own git worktree
// (T-0091): it writes code and commits, and doing that in the shared checkout
// would move HEAD under everyone else (T-0064).
//
// A dispatch that never reached a session puts the task back (T-0325): the
// transition is written first and rolled back below, rather than deferred until
// the session exists. That order is not a compromise. The status is the only
// thing excluding a SECOND start while this one prepares — startSession() refuses
// a duplicate on its `children` map, which stays empty until a process is
// actually spawned, and the worktree setup in between can run for minutes. Move
// the transition after the setup and two concurrent starts run the project's
// setup command in the same worktree.
function handleStartTask(req, res, id) {
  applyNarrowWrite(
    req,
    res,
    id,
    ['ready'],
    'task is not ready, it cannot be started from the UI',
    (task, tasks) => {
      // Archived prerequisites count as satisfied, not as missing: a task is
      // archived only once it is done or cancelled, and resolving `depends`
      // against the live file alone would make every dependent unstartable the
      // moment its prerequisite was archived (T-0156).
      const known = tasks.concat(readArchivedTasks(BACKLOG));
      const blocking = blockingDependencies(task, known);
      if (blocking.length) {
        const byId = new Map(known.map((t) => [t.id, t]));
        const listed = blocking
          .map((depId) => `${depId} (${byId.has(depId) ? byId.get(depId).status : 'not found'})`)
          .join(', ');
        const e = new Error(`cannot start ${id}: unfinished dependencies: ${listed}`);
        e.httpStatus = 409;
        // The OTHER 409 /start can give, and the one that made T-0323 a card:
        // this and the `ready` gate above are the same status code from the same
        // endpoint, so until this field existed the only thing separating them
        // was the wording of this sentence. Reword it freely now — the class
        // travels in `reason`, and a test asserts exactly that (T-0323).
        e.reason = 'blocked';
        throw e;
      }
      task.status = 'in_progress';
      return { ok: true, id, status: task.status, profile: task.profile };
    },
    async (written) => {
      // `elsewhere` is deliberately not read here, and /rework does read it
      // (T-0390). The card this moved was `ready`, so a session already running
      // on it — this board's or another's — is a task legitimately taken by an
      // agent, and putting it back to `ready` under a live one is the state
      // KEEPS_THE_TASK_TAKEN exists to prevent. /rework's card was `review`,
      // where a live session means the dispatch had nothing to do at all.
      const { session } = await startSessionFor(id, {
        kind: 'worker',
        isolate: true,
        profile: written.profile,
        ownerLocal: ownerStorageRequest(req),
      });
      if (KEEPS_THE_TASK_TAKEN.has(session)) return { session };
      return { session, ...rollBackDispatch(id, session, 'ready') };
    }
  );
}

// ---------- putting a worker on a task that is PAST `ready` ----------
// The two dispatches that are not /start: /rework, which carries `review ->
// in_progress` (T-0329), and /resume, which carries no transition at all
// (T-0333). What they refuse before doing anything is here, once, because they
// have to refuse alike — a second copy is where the two would quietly stop
// doing so.
//
// The order is the order of what the checks are about: the task, then the
// registry, then git. Asking git first would report an unknown id as a missing
// branch.
//
//   the status  — carries `reason: 'bad-status'`, which /start's own 409 does
//                 not: both of these are dispatched from the CLI as well, and
//                 there the reason is what the exit code is read from (T-0319).
//   the session — refused BEFORE anything is written or prepared, where /start
//                 lets the answer `already-running` keep the card it has just
//                 moved. /start's card was `ready`, and a session on it is a task
//                 legitimately taken; here a live session means the dispatch has
//                 nothing to do — the review session is running, or the worker
//                 still is. It is read from the SESSION RECORDS and never inferred
//                 from the status, which cannot tell a dead session from a live
//                 one. Refusing first is also what keeps doc/backlog.md untouched
//                 by a refusal.
//
//                 What those records are is half the answer and not all of it
//                 (T-0390): sessionRunner.get() reads this board's memory, and
//                 restore() deliberately skips another live board's running
//                 records, so a second board on the same project (T-0102) gets
//                 past this check. It is the registry FILE that catches that one,
//                 under the lock, inside the dispatch — and /rework's `after` step
//                 then gives back what it had already written. Asking the file
//                 here as well would buy nothing and cost every dispatch a read
//                 and a liveness check.
//   the branch  — `task/T-NNNN` is what carries the work already done. Gone, it
//                 is not an ambiguity: prepareWorktree() would create it afresh
//                 from HEAD, and the session would begin without the work it is
//                 there to continue — silently, and unrecoverably. A missing
//                 WORKTREE over a live branch is the opposite case and is NOT
//                 refused: it is recreated exactly as /start's would be, and its
//                 setup runs again, because setUpWorktree() clears the stamp for
//                 a worktree it created (T-0150).
//
// `branchLoss` is the half of that last refusal only the caller can word: what
// starting from HEAD would cost is a round for one of them and the work being
// resumed for the other.

// The branch half of that guard, on its own, because a third caller cannot take
// the whole of it: /answer's restart happens AFTER a write it must not undo, so
// it needs the question answered without the 409 this helper sends (T-0393). One
// expression for all three, so no caller can come to a different conclusion about
// the same repository.
//
// Only on a fact git actually established. A git that is missing, a project that
// is not a repository, a call that timed out — none of them say the branch is
// gone, and the dispatch refuses them on its own with its own reason a moment
// later (T-0091), which is a truer answer than this one.
function branchIsGone(state, id) {
  return state.git === 'ok' && !(state.branches || []).includes(BRANCH_PREFIX + id);
}

function guardWorkerDispatch(req, res, id, { from, conflict, branchLoss }, dispatch) {
  let task;
  try {
    task = parseBacklog(fs.readFileSync(BACKLOG, 'utf8')).find((t) => t.id === id);
  } catch (e) {
    failRequest(res, e);
    return;
  }
  if (!task) {
    json(res, 404, { error: `${id} not found` });
    return;
  }
  if (task.status !== from) {
    json(res, 409, { error: conflict, reason: 'bad-status' });
    return;
  }
  const running = sessionRunner.get(id);
  if (running && running.status === 'running') {
    json(res, 409, {
      error: 'an agent session is already running on this task',
      reason: 'already-running',
    });
    return;
  }
  gitOps.inspect(id).then((state) => {
    if (branchIsGone(state, id)) {
      json(res, 409, {
        error: `there is no ${BRANCH_PREFIX + id} branch: ${branchLoss}`,
        reason: 'no-branch',
        branch: BRANCH_PREFIX + id,
      });
      return;
    }
    return dispatch(task);
  }, (e) => failRequest(res, e)).catch((e) => answerUnhandledThrow(req, res, e));
}

// The dispatch a card returned for review never had (T-0329).
//
// `review -> in_progress` has been a legal transition all along and has never
// needed `--force`: TRANSITIONS carries it and ORCHESTRATOR.md documents it. What
// did not exist is an operation that puts a WORKER on a task past `ready` —
// /start is bound to `ready` by the transition it performs, and `tools/task.mjs
// status ... in_progress` moves the card and starts nothing.
//
// So this is /start's sibling and not a second copy of it: the same isolated
// worker session, the same rollback, the same reading of the profile from the
// file. What it refuses before any of that is above, shared with /resume.
function handleReworkTask(req, res, id) {
  const conflict = 'task is not in review, it cannot be sent back for rework from the UI';
  guardWorkerDispatch(
    req,
    res,
    id,
    {
      from: 'review',
      conflict,
      branchLoss: 'the previous round is not here, and a rework would start from HEAD and lose it',
    },
    () => {
      // Captured under the first lock and read under the second (see the mutator
      // and the rollback below). Both run inside this one request, which is what
      // makes carrying it in a variable safe.
      let previousReworked = null;
      applyNarrowWrite(
        req,
        res,
        id,
        ['review'],
        conflict,
        (t) => {
          // The round is now RECORDED rather than derived (T-0348): this is the
          // transition, so this is where it gets written down. The derivation
          // that reads it lives in parser.js's reworkRound(), because this answer
          // is not the only place it is read: `show`, `list --json`, `summary`
          // and the card all report it (T-0343).
          //
          // Order matters and is the opposite of what it used to be. The stamp
          // must happen while the task is still `review` (recordReviewExit
          // refuses otherwise), and the round must be read AFTER it, so that the
          // number reported is the round now beginning.
          //
          // What the card carried before is kept for the rollback below, which
          // restores that value rather than subtracting one: a card that had
          // never been stamped must go back to having no line at all.
          previousReworked = t.reworked;
          recordReviewExit(t, 'in_progress');
          t.status = 'in_progress';
          const round = reworkRound(t);
          return { ok: true, id, status: t.status, round, profile: t.profile };
        },
        async (written) => {
          const { session, elsewhere } = await startSessionFor(id, {
            kind: 'worker',
            isolate: true,
            profile: written.profile,
            ownerLocal: ownerStorageRequest(req),
          });
          // THE RULE (T-0390): a dispatch that started no session gives back what
          // it wrote, UNLESS the session that refused it is this board's own.
          //
          // The guard above refuses a live session before anything is written,
          // but it can only see this board's — sessionRunner.get() reads memory,
          // and restore() deliberately skips another live board's records. So a
          // second board on the same project (T-0102) gets past it, the write
          // happens, and startSession() then refuses on the registry file. Left
          // to `already-running`'s membership of KEEPS_THE_TASK_TAKEN the card
          // stayed out of `review` with a round counted for a dispatch that never
          // occurred — the exact over-count restoreReviewExit() exists to
          // prevent — and the session keeping it "taken" may be the REVIEW
          // session on that other board, which then appends its verdict to a card
          // no longer in review.
          //
          // So `elsewhere` decides, not a reason string: both refusals are
          // `already-running` and neither could stop being. Rolling back is not
          // a decision made under a live agent either — it restores exactly the
          // `review` the guard would have left had it been able to see that
          // session, which is what the guard's own comment says it is for.
          if (KEEPS_THE_TASK_TAKEN.has(session) && !elsewhere) return { session };
          // Back to `review`, which is where this transition came from — the whole
          // reason the helper takes a status instead of writing `ready` itself.
          // The recorded round goes back with it: a dispatch that started nothing
          // is not a round the card went through (T-0348).
          return {
            session,
            ...rollBackDispatch(id, session, 'review', (t) => restoreReviewExit(t, previousReworked)),
          };
        }
      );
    }
  );
}

// Putting a worker back on a card that is already `in_progress` and whose session
// is gone (T-0333): an interrupted board, a crashed worker, a rebooted machine.
// Until this existed there was no re-dispatch for that card at all — /start
// requires `ready` and /rework requires `review` — and the only way back was to
// append a `### Session questions` section so that the answer-and-restart control
// appeared: a question nobody asked, written into the description this project
// keeps as its audit trail.
//
// IT WRITES NO STATUS, AND THEREFORE HAS NO ROLLBACK. That is the one place where
// this differs from both of its siblings, and it is a consequence rather than an
// omission: /start and /rework each carry a transition, so a dispatch that
// registers no session leaves a card claiming an agent is on it, and
// rollBackDispatch() puts it back (T-0325). Here the card is `in_progress` before
// the call and `in_progress` after it whatever the dispatch answers — there is
// nothing to undo, and a rollback would have to invent a status to undo it TO.
// Do not add one.
//
// A dispatch that started nothing is still said out loud, in `session`; the card
// it leaves behind — `in_progress` with no session on it — is the state it was
// called in, and the one the watchdog already marks (T-0159).
function handleResumeTask(req, res, id) {
  guardWorkerDispatch(
    req,
    res,
    id,
    {
      from: 'in_progress',
      conflict: 'task is not in progress, there is no work on it to resume',
      branchLoss:
        'the work to resume is not here, and a resume would start from HEAD without it',
    },
    // The profile is read from the file, never taken from the request — the same
    // rule as every other session start: a command line stays out of a caller's
    // reach. `status` is what the file said a moment ago, which is what this call
    // did not change.
    (task) =>
      startSessionFor(id, { kind: 'worker', isolate: true, profile: task.profile, ownerLocal: ownerStorageRequest(req) })
        .then(({ session }) => json(res, 200, { ok: true, id, status: task.status, session }))
  );
}

// The answers of startSessionFor() that leave the task where the transition put
// it. Everything else — a worktree that could not be created, a setup that
// failed or timed out, a spawn the OS refused, a refusal for the profile or the
// concurrency cap — registered no session for this task, and `in_progress` would
// then claim an agent is on work nobody is doing (T-0325).
//
// The line is registration rather than success, which is why two non-'started'
// answers are here:
//   'disabled'        — no worker command is configured at all. Nothing was
//                       dispatched and nothing failed: the drop is a person
//                       taking the task by hand, which is the board's other
//                       supported way of working, and rolling it back would make
//                       that drop impossible to perform.
//   'already-running' — a session for this task exists (this board's or another
//                       process's). It was not started by this call, but it IS
//                       registered, and putting a task back to `ready` under a
//                       live agent is the state this card exists to prevent.
// Membership, not a list of failures: a reason added later rolls back by default,
// which is the safe side of that mistake.
//
// ONE CALLER READS THIS SET WITH A CONDITION ON IT, and the condition is not part
// of the set (T-0390). /rework wrote a status AND a rework round before
// dispatching, and its card was `review` — where a live session means the
// dispatch had nothing to do, rather than that the task is taken. So a /rework
// refused by a session on ANOTHER board gives both back; a refusal by one of this
// board's own keeps them, exactly as this set says. The condition lives at that
// call site because it is true of that endpoint and not of this set: /start's card
// was `ready`, and there `already-running` keeps the task taken whoever is running
// it.
const KEEPS_THE_TASK_TAKEN = new Set(['started', 'disabled', 'already-running']);

// Undoes a dispatch's transition after one that registered no session, and
// reports what it found: { rolledBack, status } merged into the 200 payload, so
// the answer says the status the card came from rather than the `in_progress`
// the write had set.
//
// `restoreTo` is that status, and it is a parameter rather than the `ready` this
// was born with (T-0329): /start undoes a move out of `ready` and /rework one out
// of `review`, and a helper that knew only the first would put a returned card
// into the column it was refined in — a second helper beside this one would be
// the same mistake made twice.
//
// The condition is load-bearing and is NOT redundant with the write above. The
// backlog lock is taken twice, not held across the session start — it cannot be:
// `git worktree add` and the project's setup command run in between and take
// minutes. In that window a person, a `tools/task.mjs status` call or another
// endpoint may move the card, and their decision outranks this repair: a
// rollback that overwrites it is worse than the state it fixes. So the previous
// status is restored only from exactly the state the transition left, and
// anything else is left alone and said out loud. Do not simplify this into an
// unconditional write.
// `undo` is an optional second thing to put back, applied under the same lock and
// on exactly the same condition as the status (T-0348): /rework writes a round
// down before it dispatches, and a dispatch that registered no session did not
// happen. A parameter rather than knowledge of the caller, for the same reason
// `restoreTo` is one — the helper serves /start too, and /start has nothing to
// undo beyond the status.
function rollBackDispatch(id, session, restoreTo, undo) {
  let outcome;
  try {
    outcome = updateBacklog(BACKLOG, (tasks) => {
      const task = tasks.find((t) => t.id === id);
      if (!task) return { rolledBack: false };
      if (task.status !== 'in_progress') return { rolledBack: false, status: task.status };
      task.status = restoreTo;
      if (undo) undo(task);
      return { rolledBack: true, status: task.status };
    });
  } catch (e) {
    // The dispatch has already failed; failing the request on top of that would
    // hide the reason the caller actually needs. The card keeps `in_progress`,
    // which the watchdog reports as a status with no session behind it (T-0159).
    console.error(`${id}: could not put the task back after ${session}: ${e.message}`);
    return { rolledBack: false };
  }
  if (outcome.rolledBack) {
    console.error(`${id}: no session was started (${session}) — the task is back in ${restoreTo}`);
  } else {
    console.error(
      `${id}: no session was started (${session}), and the task is no longer in_progress` +
        `${outcome.status ? ` (${outcome.status})` : ''} — it was left as it is`
    );
  }
  return outcome;
}

// Statuses whose task can still be picked up by a session. Past them a run
// profile describes nothing that will ever run, so the board does not offer it.
const PROFILE_STATUSES = ['backlog', 'open', 'ready', 'in_progress', 'review'];

// Sets the task's run profile, and only that: it changes no status and starts
// nothing (T-0108). The value must be one the user declared in
// BRIEFBOARD_PROFILES — the board offers exactly that list, and the check here is
// the real one; the empty string clears the field back to the default.
function handleProfileTask(req, res, id) {
  readJsonBody(req, (err, body) => {
    try {
      if (err) {
        const status = err.httpStatus || 400;
        json(res, status, { error: err.message }, status === 413 ? { Connection: 'close' } : undefined);
        return;
      }
      if (body.profile !== undefined && body.profile !== null && typeof body.profile !== 'string') {
        throw badRequest('profile must be a string');
      }
      const profile = String(body.profile == null ? '' : body.profile).trim();
      if (profile && !sessionRunner.profiles.includes(profile)) {
        throw badRequest(
          sessionRunner.profiles.length
            ? `profile must be one of: ${sessionRunner.profiles.join(', ')}`
            : 'no run profiles are configured (BRIEFBOARD_PROFILES)'
        );
      }
      applyNarrowWrite(
        req,
        res,
        id,
        PROFILE_STATUSES,
        'task is closed, its run profile can no longer be changed',
        (task) => {
          task.profile = profile;
          return { ok: true, id, profile: task.profile };
        }
      );
    } catch (e) {
      failRequest(res, e);
    }
  });
}

// Replaces the task's whole label list, and only that: no status changes and
// nothing is started (T-0279).
//
// Every status is accepted, which is the deliberate difference from /profile
// above: a run profile past `review` describes nothing that will ever run, while
// a label is classification, and a closed task is exactly what someone filters
// by label in a report. An archived task is still refused — applyNarrowWrite
// reads and writes BACKLOG alone, so a task living in doc/backlog-archive.md is
// a 404, and the archive's read-only rule arrives by itself.
function handleLabelsTask(req, res, id) {
  readJsonBody(req, (err, body) => {
    try {
      if (err) {
        const status = err.httpStatus || 400;
        json(res, status, { error: err.message }, status === 413 ? { Connection: 'close' } : undefined);
        return;
      }
      // The list's shape is this endpoint's own: JSON has arrays, so the whole
      // list arrives as one, and a bare string is a caller who sent the CLI's
      // comma-separated argument to the wrong door. Absent means the empty list,
      // as it does on /profile.
      if (body.labels !== undefined && body.labels !== null && !Array.isArray(body.labels)) {
        throw badRequest('labels must be an array of strings');
      }
      // The name rules live in server/parser.js, shared with the parser and with
      // `tools/task.mjs labels`; here they only change shape into a 400.
      let labels;
      try {
        labels = checkLabels(body.labels);
      } catch (e) {
        throw badRequest(e.message);
      }
      applyNarrowWrite(
        req,
        res,
        id,
        STATUSES,
        // Unreachable while every status is accepted, and kept because
        // applyNarrowWrite's contract is a status list plus what to say about it.
        'task is in no status whose labels can be changed',
        (task) => {
          task.labels = labels;
          return { ok: true, id, labels: task.labels };
        }
      );
    } catch (e) {
      failRequest(res, e);
    }
  });
}

// ---------- starting a session on a task already in its own status ----------
// Two buttons in the card's dialog, not drops: the task is ALREADY in the status
// whose session this is, so there is no column to move it into and no status to
// set. These are the task endpoints that write nothing to doc/backlog.md at all —
// rewriting the file to change nothing would repaint every open board for nothing,
// and the session's own output is the whole of what either action produces.
//
// They differ only in the status they require and the kind they start, so the
// body lives here once: a second copy is how the two would drift apart on the
// parts that must not differ — reading the profile from the file rather than from
// the request, and refusing an unknown id or a status with nothing to run.
function startSessionOnTask(req, res, id, { from, kind, conflict, onStarted }) {
  let task;
  try {
    task = parseBacklog(fs.readFileSync(BACKLOG, 'utf8')).find((t) => t.id === id);
  } catch (e) {
    failRequest(res, e);
    return;
  }
  // Both refusals carry their class (T-0323), the same two names and the same
  // spelling applyNarrowWrite uses: /review is dispatched from the CLI too, and
  // there the reason is what the exit code is read from.
  if (!task) {
    json(res, 404, { error: `${id} not found`, reason: 'no-task' });
    return;
  }
  if (task.status !== from) {
    json(res, 409, { error: conflict, reason: 'bad-status' });
    return;
  }
  // The profile is read from the file, never taken from the request — the same
  // rule as every other session start: a command line stays out of a caller's reach.
  startSessionFor(id, { kind, profile: task.profile })
    .then(({ session }) => {
      if (session === 'started') onStarted?.();
      json(res, 200, { ok: true, id, status: task.status, session });
    })
    .catch((e) => answerUnhandledThrow(req, res, e));
}

// Manual briefs share the CLI's backlog lock and file naming rules. The board
// only creates the first one. A saved file always survives a failed link write.
function briefConflict(reason) {
  throw Object.assign(new Error('Cannot prepare this brief. Check the task and try again.'), { httpStatus: 409, reason });
}

function briefPaths() {
  for (const dir of [DOC_DIR, BRIEF_DIR]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) briefConflict('unsafe-folder');
  }
  for (const file of [BACKLOG, ARCHIVE, BACKLOG + '.lock']) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) briefConflict('unsafe-folder');
  }
}

function manualBrief(task, body) {
  const clean = (key, max) => {
    const value = body[key];
    if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
      throw badRequest('Invalid brief fields');
    }
    return value.trim();
  };
  const outcome = clean('outcome', 2000).replace(/\s+/g, ' ');
  const scope = clean('scope', 1000).replace(/\s+/g, ' ');
  const checks = clean('criteria', 3000).split(/\r\n?|\n/).map(x => x.trim()).filter(Boolean);
  if (!outcome || !checks.length || checks.length > 50) throw badRequest('Enter an outcome and 1–50 checks');
  const heading = task.id + '-01 · ' + task.title;
  const text = '# ' + heading + '\n\n## Context\n' + task.title +
    '\n\n## Solution\n' + outcome + '\n\n## Scope\n' + (scope || '—') +
    '\n\n## Acceptance criteria\n' + checks.map(x => '- [ ] ' + x).join('\n') + '\n';
  if (extractCriteria(text).length !== checks.length) throw badRequest('Check the brief headings');
  return text;
}

function briefStep(task, body, tasks) {
  const action = body.action;
  const saving = action === 'save';
  const creating = saving || action === 'preview';
  const id = task.id;
  const briefId = id + '-01';
  if (!['backlog', 'open'].includes(task.status)) briefConflict('bad-status');
  if (sessionRunner.get(id)?.status === 'running') briefConflict('already-running');
  const file = findBriefFile(BRIEF_DIR, briefId);
  let text;
  if (creating) {
    if (task.briefs.length || file) briefConflict('brief-exists');
    text = manualBrief(task, body);
  } else {
    if (task.status !== 'open' || task.briefs.length !== 1 || task.briefs[0] !== briefId || !file) {
      briefConflict('changed');
    }
    const meta = fs.lstatSync(file);
    if (!meta.isFile() || meta.nlink !== 1 || meta.size > MAX_BODY_BYTES) briefConflict('unsafe-folder');
    text = fs.readFileSync(file, 'utf8');
    const checks = extractCriteria(text);
    if (!text.startsWith('# ' + briefId + ' · ') || !checks.length || checks.some(x => !x)) {
      briefConflict('incomplete');
    }
  }
  const revision = require('node:crypto').createHash('sha256').update(JSON.stringify([task, text])).digest('hex');
  if (saving || action === 'approve') {
    if (body.revision !== revision) briefConflict('changed');
    if (fs.lstatSync(BACKLOG + '.tmp', { throwIfNoEntry: false })) briefConflict('unsafe-folder');
    if (saving) {
      fs.mkdirSync(BRIEF_DIR, { recursive: true });
      briefPaths();
      fs.writeFileSync(path.join(BRIEF_DIR, briefId + '-task.md'), text, { flag: 'wx' });
      task.briefs.push(briefId);
      task.status = 'open';
    } else {
      if (awaitsAnswer(task)) briefConflict('questions');
      if (blockingDependencies(task, tasks.concat(readArchivedTasks(BACKLOG))).length) briefConflict('blocked');
      task.status = 'ready';
    }
  }
  return { id, status: task.status, text, revision };
}

function handleBriefDraft(req, res, id) {
  if (!ownerStorageRequest(req)) return json(res, 403, { error: 'Open the local board directly.' });
  readJsonBody(req, (err, body) => {
    try {
      if (err) return failRequest(res, err);
      const { action } = body;
      if (!['preview', 'save', 'read', 'approve'].includes(action)) throw badRequest('Unknown brief action');
      const fields = ['action'];
      if (action === 'save' || action === 'approve') fields.push('revision');
      if (action === 'preview' || action === 'save') fields.push('outcome', 'criteria', 'scope');
      if (Object.keys(body).some(k => !fields.includes(k))) throw badRequest('Unexpected brief field');
      briefPaths();
      if (action === 'preview' || action === 'read') {
        const tasks = parseBacklog(fs.readFileSync(BACKLOG, 'utf8'));
        const task = tasks.find(t => t.id === id);
        if (!task) return json(res, 404, { error: 'Task not found' });
        return json(res, 200, briefStep(task, body, tasks), { 'Cache-Control': 'no-store' });
      }
      applyNarrowWrite(req, res, id, action === 'save' ? ['backlog', 'open'] : ['open'],
        'Task changed. Reopen it before continuing.', (task, tasks) => {
          briefPaths();
          return briefStep(task, body, tasks);
        });
    } catch (e) {
      failRequest(res, e);
    }
  });
}

// The briefing session started by hand (T-0141). The drop into Open starts one
// only for a task nobody has briefed yet; every other case is this button — a
// brief that went stale, a session that died before writing one, a task that came
// back up out of the backlog and needs its brief revisited after all. Which of
// those it is only a human can say, so the action stays offered for any task in
// `open` on a board with BRIEFBOARD_SESSION_CMD configured.
function handleBriefingSession(req, res, id) {
  startSessionOnTask(req, res, id, {
    from: 'open',
    conflict: 'task is not in open, the briefing session has nothing to brief',
  });
}

// The review session (T-0122). It is not a transition — the worker's own
// `in_progress → review` already made that one. The session is bounded on the
// other side too: it reads the branch's diff and the briefs, runs the tests, and
// appends a "### Review verdict" section. It sets no status at all, `done` least
// of all, and it does not merge (T-0117) — a verdict prepares a human's decision,
// it is not one.
//
// It runs in the project directory, never in a worktree of its own: the diff it
// reads belongs to the branch the WORKER created, and the verdict goes to the
// shared backlog. Isolation would put it on a copy where neither is what it
// looks at.
function handleReviewSession(req, res, id) {
  startSessionOnTask(req, res, id, {
    from: 'review',
    kind: 'orchestrator',
    conflict: 'task is not in review, the review session has nothing to review',
    onStarted: () => observeTaskFact(PROJECT, 'review_requested', id, { dispatch: 'started' }),
  });
}

// ---------- closing the task from the board (T-0148) ----------
// The end of the path the board used to break off at. It does the two steps it
// can verify and undo nothing of the one it cannot: the merge stays a human's,
// as decided in T-0117 and not reopened here.
//
// The accept gate refuses on a definite "not merged" — exactly one branch
// matches the task and the checkout's HEAD does not contain it — and on a merge
// check that could not be made at all (T-0389, the rule is server/closing.js).
// A task nobody branched for (a documentation task, a fix made by hand) has
// nothing to check and is accepted as it always was. With SEVERAL matching
// branches the board says so and still accepts: refusing a human's judgement
// over an ambiguity the board itself could not resolve would be worse than
// recording it. Removing a worktree in that state is refused instead — that one
// deletes.

// What each refusal of the merge check says, beside the class in `reason`. The
// wording of `not-merged` is the one it has always had — it names the branch and
// what to do about it — while the other two say the opposite thing: there is
// nothing to merge here, the check itself is what failed (T-0389).
const ACCEPT_REFUSAL = {
  'not-merged': (state) => `${state.branch} is not merged into ${state.head || 'HEAD'}; merge it first`,
  timeout: () =>
    'git did not answer, so nothing checked whether the branch is merged; ' +
    'accepting is terminal, so the board will not record it on a check that did not happen',
  'check-failed': () =>
    'git could not say whether the branch is merged; accepting is terminal, so the ' +
    'board will not record it on a check that did not happen',
};

function handleDoneTask(req, res, id) {
  gitOps.inspect(id).then((state) => {
    // Three answers from git, not two, and the third one used to fall through to
    // accept (T-0389): a git that could not be asked at all reports no branch and
    // no merge, which is exactly what a task nobody branched for reports.
    const check = mergeCheck(state);
    if (!check.accept) {
      const say = ACCEPT_REFUSAL[check.reason];
      json(res, 409, {
        error: say ? say(state) : `the merge check could not be made (${check.reason})`,
        reason: check.reason,
        branch: state.branch,
        detail: check.detail,
      });
      return;
    }
    applyNarrowWrite(
      req,
      res,
      id,
      ['review'],
      'task is not in review, it cannot be accepted from the UI',
      (task) => {
        // Accepting is an exit from review too, and stamping it is what makes
        // the record readable at all (T-0348): a card accepted on its first
        // review carries `- reworked: 0`, which is a statement, where an absent
        // line would be indistinguishable from a backlog written before this
        // existed. Without this line the field records only the cards that WERE
        // sent back — the half nobody was ever in doubt about.
        recordReviewExit(task, 'done');
        task.status = 'done';
        task.closed = nowStamp();
        // What the acceptance rests on, in the answer (T-0389). `merged` is the
        // only value that says a branch was verified; `no-git` and `not-a-repo`
        // say this acceptance carries no merge check at all, which is a
        // different fact from a verified one and used to be indistinguishable
        // from it. Recording it on the CARD is T-0384's, not this field's.
        return { ok: true, id, status: task.status, closed: task.closed, mergeCheck: check.check };
      },
      check.check === 'merged' && state.head && state.head !== 'HEAD' && state.head !== state.branch
        ? () => observeTaskFact(PROJECT, 'integration_reachability_observed', id, { verification: 'task-branch-reachable' })
        : undefined
    );
  }, (e) => failRequest(res, e)).catch((e) => answerUnhandledThrow(req, res, e));
}

// A closed task may live in the archive, and cleaning up after it must not stop
// working the day it is moved there (T-0156).
function findTask(id) {
  const live = parseBacklog(fs.readFileSync(BACKLOG, 'utf8')).find((t) => t.id === id);
  return live || readArchivedTasks(BACKLOG).find((t) => t.id === id) || null;
}

// Statuses whose worktree the board may remove: the work is being judged, or it
// is accepted. In `in_progress` that directory is where the work still IS, and a
// worker the board did not start leaves no registry record to notice — so the
// status is the guard that does not depend on one.
const WORKTREE_REMOVE_STATUSES = ['review', 'done'];

const REMOVE_REFUSAL = {
  'no-git': 'git is not available here',
  'not-a-repo': 'the project is not a git working tree',
  'no-worktree': 'there is no worktree for this task',
  'no-branch': 'no branch for this task, so nothing says the work is safe',
  'ambiguous-branch': 'several branches match this task; the board will not guess which one',
  'not-merged': 'the branch is not merged, and an unmerged worktree is the only copy of its work',
  dirty: 'the worktree has uncommitted changes',
  'remove-failed': 'git refused to remove the worktree',
  // Not the same news as `remove-failed` above, and it used to arrive as it:
  // with no key here the fallback said "the worktree was not removed", and the
  // card's own fallback said git refused. It did not refuse — it never answered,
  // and `detail` names which call is outstanding (T-0317). Either phase of the
  // removal can end this way (T-0312, T-0316).
  timeout: 'git did not answer',
};

// The board's only write to git, and it is deliberately the narrow one: remove
// this task's worktree, under the rules of T-0099 (server/git.js applies them).
// It never merges, never deletes a branch and never passes `--force`; the
// backlog is not touched at all, so there is no transition and no SSE frame.
function handleRemoveWorktree(req, res, id) {
  let task;
  try {
    task = findTask(id);
  } catch (e) {
    failRequest(res, e);
    return;
  }
  if (!task) {
    json(res, 404, { error: `${id} not found` });
    return;
  }
  if (!WORKTREE_REMOVE_STATUSES.includes(task.status)) {
    json(res, 409, {
      error: `task is in ${task.status}; the board removes a worktree only in ${WORKTREE_REMOVE_STATUSES.join(' or ')}`,
      reason: 'bad-status',
    });
    return;
  }
  const session = sessionRunner.get(id);
  if (session && session.status === 'running') {
    json(res, 409, { error: 'an agent session is running in that worktree', reason: 'session-running' });
    return;
  }
  gitOps.removeWorktree(id).then((result) => {
    if (result.ok) {
      json(res, 200, { ok: true, id, worktree: result.worktree });
      return;
    }
    json(res, result.reason === 'no-worktree' ? 404 : 409, {
      error: REMOVE_REFUSAL[result.reason] || 'the worktree was not removed',
      reason: result.reason,
      detail: result.detail || '',
    });
  }, (e) => failRequest(res, e)).catch((e) => answerUnhandledThrow(req, res, e));
}

// Adding a key here is the only way to add an action — literally, since the
// route below is built from these keys. It used to be a second list, and the
// header comment of this file a third; the header had gone three actions stale
// (T-0229) and nothing noticed for as long as it took a human to read it.
//
// `in_progress → review` by hand is deliberately NOT one of them (T-0148). The
// transition asserts "this work is finished and ready to be judged", and only
// whoever read the branch can assert it; a button would let a dead worker's task
// be pushed to review with nothing behind it, which is exactly the state the
// gate above then has to catch. The case it would serve — a worker that died
// before writing its status (T-0118) — is visible on the card as a session that
// ended, and its honest repairs are restarting the session or one CLI command.
const TASK_ACTIONS = {
  cancel: handleCancelTask,
  open: handleOpenTask,
  backlog: handleReturnToBacklog,
  'brief-draft': handleBriefDraft,
  briefing: handleBriefingSession,
  start: handleStartTask,
  rework: handleReworkTask,
  resume: handleResumeTask,
  answer: handleAnswerTask,
  profile: handleProfileTask,
  labels: handleLabelsTask,
  review: handleReviewSession,
  done: handleDoneTask,
  'remove-worktree': handleRemoveWorktree,
};

// The action is part of the path and each handler hard-codes the one edit it
// performs, so there is deliberately no generic "set any status" endpoint
// (agents/PROTOCOL.md §3.6). The id pattern is the strict one every task route
// uses; the actions are spelled out rather than left to `\w+` so an unknown one
// is a 404 from the router, before any handler lookup.
const TASK_ACTION_RE = new RegExp(
  `^/api/task/(T-\\d{4})/(${Object.keys(TASK_ACTIONS).join('|')})$`
);

// The actions that read a JSON body, and therefore have a Content-Type to check.
const BODY_ACTIONS = ['brief-draft', 'answer', 'profile', 'labels'];

function badRequest(message) {
  const e = new Error(message);
  e.httpStatus = 400;
  return e;
}

// Calls cb(err, value) exactly once; `err.httpStatus` carries the status to
// answer with. Past the cap nothing more is buffered and the rest of the stream
// is drained, so a client streaming gigabytes costs a constant amount of memory.
function readJsonBody(req, cb) {
  const chunks = [];
  let size = 0;
  let settled = false;
  const settle = (err, value) => {
    if (settled) return;
    settled = true;
    cb(err, value);
  };
  req.on('data', (chunk) => {
    if (settled) return;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      chunks.length = 0;
      const e = new Error('request body too large');
      e.httpStatus = 413;
      settle(e);
      req.resume(); // drain the rest without buffering it
      return;
    }
    chunks.push(chunk);
  });
  req.on('error', (err) => settle(err));
  req.on('end', () => {
    if (settled) return;
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text.trim()) {
      settle(null, {}); // no fields; validation then reports what is missing
      return;
    }
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      settle(badRequest('malformed JSON body'));
      return;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      settle(badRequest('body must be a JSON object'));
      return;
    }
    settle(null, value);
  });
}

// The single set of rules for a piece of description text, applied to whatever
// field carries it: `description` when a task is created, `text` when an answer
// is appended. Structure-lookalike lines are deliberately NOT rejected -
// serializeBacklog() escapes them (T-0080), and a second rule refusing them
// would contradict the first; a markdown heading in an answer is ordinary text.
// Throws an Error with httpStatus 400.
function validateDescriptionText(value, field) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw badRequest(`${field} must be a string`);
  }
  const text = String(value == null ? '' : value).replace(/\r\n?/g, '\n');
  if (text.length > MAX_DESCRIPTION_LEN) {
    throw badRequest(`${field} must be at most ${MAX_DESCRIPTION_LEN} characters`);
  }
  return text;
}

// Beyond type/length rules, one check guards the backlog file format itself: a
// newline in the title would split the "## T-NNNN · ..." header line and corrupt
// every task after it.
// Throws an Error with httpStatus 400 on the first violation.
function validateNewTask(body) {
  const bad = (message) => {
    throw badRequest(message);
  };
  if (body.title !== undefined && typeof body.title !== 'string') bad('title must be a string');
  const title = String(body.title == null ? '' : body.title).trim();
  if (!title) bad('title is required');
  if (title.length > MAX_TITLE_LEN) bad(`title must be at most ${MAX_TITLE_LEN} characters`);
  if (/[\r\n]/.test(title)) bad('title must not contain line breaks');

  const type = body.type === undefined || body.type === null ? 'feature' : body.type;
  if (!TASK_TYPES.includes(type)) bad(`type must be one of: ${TASK_TYPES.join(', ')}`);

  const priority = body.priority === undefined || body.priority === null ? 'Medium' : body.priority;
  if (!PRIORITIES.includes(priority)) bad(`priority must be one of: ${PRIORITIES.join(', ')}`);

  const description = validateDescriptionText(body.description, 'description');

  // The list's shape is the one POST /api/task/:id/labels already takes: JSON
  // has arrays, so the whole list arrives as one, and a bare string is a caller
  // who sent the CLI's comma-separated argument to the wrong door. Absent, null
  // and [] all mean "no labels" - a task without one is not an error anywhere
  // (T-0280), and this endpoint does not make it one (T-0282).
  if (body.labels !== undefined && body.labels !== null && !Array.isArray(body.labels)) {
    bad('labels must be an array of strings');
  }
  // The name rules live in server/parser.js, shared with the parser and with
  // `tools/task.mjs add --labels`; here they only change shape into a 400, and
  // they run before addTask() so a refused list writes nothing.
  let labels;
  try {
    labels = checkLabels(body.labels);
  } catch (e) {
    bad(e.message);
  }
  return { title, type, priority, description, labels };
}

// The task always lands in `backlog`; this endpoint can set no other status
// (agents/PROTOCOL.md §3.6). The write goes through the same addTask() helper
// `tools/task.mjs add` uses, so id allocation, file format and the
// cross-process lock are shared with the CLI.
function handleCreateTask(req, res) {
  readJsonBody(req, (err, body) => {
    try {
      if (err) {
        const status = err.httpStatus || 400;
        // A 413 is answered while the client may still be sending; close the
        // connection afterwards instead of trying to keep it alive mid-body.
        json(res, status, { error: err.message }, status === 413 ? { Connection: 'close' } : undefined);
        return;
      }
      const fields = validateNewTask(body);
      const id = addTask(BACKLOG, fields);
      json(res, 201, { ok: true, id });
    } catch (e) {
      failRequest(res, e);
    }
  });
}

// ---------- the external item contract (T-0485) ----------

/**
 * A store read that ANSWERS however it goes (T-0548).
 *
 * Before this, the two GET routes below called readItems() / readDecisions()
 * unguarded. A store file that exists and cannot be read — a directory in its
 * place, a permission error, a Windows file lock — threw straight out of the
 * request handler, so nothing wrote a response at all. Measured on a real board
 * with doc/items.md made a directory: `GET /api/item` answered **400 with a
 * zero-length body after 28.5 s**, and none of those 28.5 s were filesystem
 * work. The read failed in under a millisecond; what took the half-minute was
 * Node closing an unanswered request — requestTimeout (20 s, set in
 * createBoardServer) enforced on connectionsCheckingInterval's 30 s sweep, so
 * anywhere in 20–50 s — after which the clientError handler wrote the bodyless
 * `400 Bad Request` that reached the client. Reproduced in isolation: the same
 * shape with a 250 ms sweep answered at 20.1 s, and with the stock 30 s sweep
 * at 30.0 s.
 *
 * That delay is the whole cost. T-0526 built a third nav state for exactly this
 * case — a mark saying the board could not find out, so that "nothing needs
 * you" and "I could not read the store" stop drawing the same picture — and the
 * client half was already correct. It simply had nothing to draw for half a
 * minute.
 *
 * Every throw is answered, not only the tagged one. What a caller observes is
 * the same either way — the board could not read this store back — and a route
 * that answers only the failures it anticipated is the same route that hung
 * here. Which failure it actually was goes to the log, where a maintainer reads
 * it; `reason` names what the caller can act on.
 *
 * Returns the read, or null when it has already answered.
 */
function readStoreOrRefuse(res, read, what) {
  try {
    return read();
  } catch (e) {
    console.error(`${what} could not be read:`, e);
    const stated = e && e.reason === STORE_READ_REASONS.STORE_UNREADABLE;
    json(
      res,
      (stated && e.httpStatus) || 500,
      {
        error: stated ? e.message : `${what} could not be read; the board cannot say what is in it`,
        reason: STORE_READ_REASONS.STORE_UNREADABLE,
      },
      { 'Cache-Control': 'no-store' }
    );
    return null;
  }
}

// The one route by which something that is not this board hands briefboard a
// structured item. Everything it does is in server/items.js; what lives here is
// only the HTTP shape, so the boundary cannot grow a second validation or a
// second store of its own.
function handleSubmitItem(req, res) {
  readJsonBody(req, (err, body) => {
    try {
      if (err) {
        // readJsonBody() answers a sentence with no code, which on this route
        // would leave the two commonest refusals — an unreadable body and one
        // past MAX_BODY_BYTES — as the only ones a producer cannot branch on
        // (T-0486). itemBodyRefusal() names them in the item vocabulary and
        // changes neither the reader nor the cap.
        const refusal = itemBodyRefusal(err);
        json(
          res,
          refusal.httpStatus,
          { error: refusal.message, reason: refusal.reason },
          refusal.httpStatus === 413 ? { Connection: 'close' } : undefined
        );
        return;
      }
      // 201 for a fresh revision (a pair never seen before, or the same pair
      // with different content — Track B, B-06 decision 3); 200 for a
      // duplicate, which created nothing (decision 2). The boundary's own
      // `duplicate` flag decides it, not a second check of the store here.
      const answer = acceptItem(BACKLOG, body);
      json(res, answer.duplicate ? 200 : 201, answer);
    } catch (e) {
      failRequest(res, e);
    }
  });
}

// ---------- the durable human decision (T-0509) ----------

// The route to server/decisions.js, which until now was reachable from the CLI
// alone — so a board could offer no decision control at all, because there was
// nothing for it to POST to.
//
// It validates NOTHING of its own. buildDecisionRecord() is the one validator,
// and it is called here only so the ORDER is right: it refuses an unnamed actor
// before anything looks at the subject, and this call writes nothing, so a
// refusal leaves the store untouched. THE ACTOR IS GIVEN AND NEVER INFERRED —
// there is no os.userInfo(), no git config, no environment variable and no
// default anywhere on this route.
function handleRecordDecision(req, res) {
  readJsonBody(req, (err, body) => {
    try {
      if (err) {
        const status = err.httpStatus || 400;
        json(res, status, { error: err.message }, status === 413 ? { Connection: 'close' } : undefined);
        return;
      }
      const fields = {
        actor: body.actor,
        subject: body.subject,
        type: body.type,
        reason: body.reason,
        context: body.context,
      };
      let probe;
      try {
        probe = buildDecisionRecord(fields);
      } catch (e) {
        if (e.reason === 'invalid-decision') {
          json(res, 400, { error: e.message, reason: e.reason });
          return;
        }
        throw e;
      }
      // A task id is this board's own namespace, so a decision about a task it
      // does not have is a typo rather than a record — refused with the exit
      // class the board already has for that (BOARD_EXITS), never a new one. An
      // ITEM id is producer-assigned and opaque and is deliberately not checked:
      // making the board's vocabulary a gate on the producer's is what the item
      // contract already refuses to do. `tools/task.mjs decision-record` makes
      // the same two checks in the same order.
      if (probe.subject.kind === 'task' && !findTask(probe.subject.id)) {
        json(res, 404, { error: `task ${probe.subject.id} not found`, reason: 'no-task' });
        return;
      }
      const { file, record } = appendDecision(BACKLOG, fields);
      json(res, 201, { ok: true, file: path.basename(file), decision: record });
    } catch (e) {
      failRequest(res, e);
    }
  });
}

// ---------- answering a session's questions (T-0085) ----------

// Restarting resumes the session that asked, and which one that is follows from
// the status: a question from `in_progress` is a worker's (T-0101), one from
// `review` is the review session's (T-0122), and running the briefing kind in
// either place would re-brief a task long past refinement — in the shared
// checkout, where a worker must never write.
function restartOptions(status, profile) {
  if (status === 'in_progress') return { kind: 'worker', isolate: true, profile };
  if (status === 'review') return { kind: 'orchestrator', profile };
  return { profile };
}

// The restart, guarded the way its siblings are (T-0393).
//
// /rework and /start refuse a dispatch whose `task/T-NNNN` branch is gone,
// because prepareWorktree() would then create it afresh from HEAD and the
// session would begin without the work it is there to continue — silently, and
// unrecoverably. This restart is the same dispatch and did not carry the check:
// the ORCHESTRATOR.md §7 sweep removes a worktree and deletes the branch in two
// steps, and after it an answer with `restart` came back 200 / `started` on a
// worker that had restarted from nothing.
//
// TWO THINGS THAT MUST NOT BE CONFLATED, and this is the whole of the fix. The
// answer the person typed is CONTENT: it is already appended to the card by the
// time this runs, and it is theirs. The restart is an ACTION on top of it. So
// the guard refuses the action and leaves the content alone — failing the whole
// request would lose a person's writing to protect them from a dispatch, which
// is a worse trade than the defect. That is why the check is here, in the
// `after` step, and not in guardWorkerDispatch(), which refuses before any write.
//
// Only the ISOLATED dispatch is guarded, and that is not a shortcut: the branch
// is what a worktree would be created for. A briefing restart and the review
// session run in the project directory, have no branch of their own, and would
// be refused for a branch they never wanted.
const NO_BRANCH_RESTART = 'the work to carry on is not here, and a restart would begin from HEAD without it';

async function restartAfterAnswer(id, written) {
  const options = restartOptions(written.status, written.profile);
  if (options.isolate) {
    // A rejection is not a verdict about the branch — inspect() rejects only on
    // an id no route can produce — and swallowing it here rather than letting it
    // reach applyNarrowWrite's catch is what keeps `session` in the answer: that
    // catch drops the whole `after` result, so the caller would be told nothing
    // about the dispatch at all.
    const state = await gitOps.inspect(id).catch(() => ({ git: 'error' }));
    if (branchIsGone(state, id)) {
      return {
        // The refusal half of the pair — `answered` above is the other, and
        // neither is enough alone: a 200 that mentions only the write reads as
        // success, and a refusal that mentions only itself reads as though
        // nothing was saved.
        //
        // One class in two places for two readers — the UI reads `session`, which
        // is where every other answer of this dispatch lands ('started',
        // 'disabled', 'already-running'), and a machine caller reads `reason`,
        // which is the class field of PROTOCOL §3.6 and BOARD_EXITS. Written from
        // one constant so they cannot come to disagree.
        session: 'no-branch',
        reason: 'no-branch',
        branch: BRANCH_PREFIX + id,
        detail: `there is no ${BRANCH_PREFIX + id} branch: ${NO_BRANCH_RESTART}`,
      };
    }
  }
  // The restart undoes no write of its own (the answer is the person's text and
  // is already saved), so `elsewhere` decides nothing here and is not carried
  // into the answer: `session` is the whole of what this dispatch reports.
  return { session: (await startSessionFor(id, options)).session };
}

// The only endpoint that writes description *text*, and it only ever APPENDS,
// under the "### Answers" heading. A description is the shared carrier of
// refinement decisions, review comments and worker reports written by different
// agents at different times; letting a browser replace it wholesale would be a
// way to lose all of that to one bad request. Editing what is already written is
// not offered here at all - it would need its own answer to versioning.
//
// The status is not touched: answering is not a transition. The task stays where
// it is and it is the restarted session that moves it on. Which statuses accept
// an answer is ANSWER_STATUSES — the same list awaitsAnswer() raises the marker
// from, so there can be no card marked "needs answer" that has nothing to answer.
function handleAnswerTask(req, res, id) {
  readJsonBody(req, (err, body) => {
    try {
      if (err) {
        const status = err.httpStatus || 400;
        json(res, status, { error: err.message }, status === 413 ? { Connection: 'close' } : undefined);
        return;
      }
      const text = validateDescriptionText(body.text, 'text');
      if (!text.trim()) throw badRequest('text is required');
      if (body.restart !== undefined && typeof body.restart !== 'boolean') {
        throw badRequest('restart must be a boolean');
      }
      applyNarrowWrite(
        req,
        res,
        id,
        ANSWER_STATUSES,
        `task is not in ${ANSWER_STATUSES.join(' or ')}, it is not waiting for an answer`,
        (task) => {
          // The status alone is not enough: a task without the questions section
          // means nobody asked anything, and there is nothing to answer.
          if (!awaitsAnswer(task)) {
            const e = new Error(`${id} has no ${SESSION_QUESTIONS_HEADING} section to answer`);
            e.httpStatus = 409;
            throw e;
          }
          task.description = appendDescriptionSection(task.description, ANSWERS_SECTION, text);
          // `answered` is the write said in its own field, on every answer and
          // not only on the ones that refuse a restart (T-0393). A restart that
          // is refused answers 200 like every other one here, and `ok` alone
          // cannot tell "the text is on the card" from "the request was
          // well-formed" — which is exactly the pair a caller has to read apart.
          return { ok: true, answered: true, id, status: task.status, profile: task.profile };
        },
        // Not transactional with the write, like every other `after`: the answer
        // is saved and valuable on its own, so a session that will not start is
        // reported in the payload rather than undoing it.
        body.restart === true ? (written) => restartAfterAnswer(id, written) : null
      );
    } catch (e) {
      failRequest(res, e);
    }
  });
}

// ---------- server ----------
// The routing itself. What Node is handed is handleRequest below, which is this
// with the boundary of T-0552 around it.
const routeRequest = (req, res) => {
  // Before routing, and on reads as well as writes: a rebound page reading the
  // backlog, a brief or a session log leaks the project just as surely as a
  // write changes it (T-0226).
  if (!hostAllowed(req)) {
    // The rejected name is quoted back so a proxy is diagnosable, truncated
    // because a header this side has not accepted may be kilobytes long.
    const seen = String(req.headers.host || '').slice(0, 80) || '(absent)';
    json(res, 403, {
      error: `Host ${seen} is not this board; set BRIEFBOARD_ALLOWED_HOSTS to reach it through a proxy`,
    });
    return;
  }

  // req.url is not guaranteed to be a parseable URL: "GET // HTTP/1.1" yields
  // "//", which the WHATWG parser rejects with a TypeError. Uncaught inside
  // this callback that would take the process down for every connected client.
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    json(res, 400, { error: 'malformed request URL' });
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    const ui = readUiHtml();
    const etag = `W/"${ui.mtimeMs}-${ui.body.length}"`;
    if (req.headers['if-none-match'] === etag) {
      // On the 304 too: a browser updates the stored response's headers from the
      // ones a 304 carries, so a policy sent only with the body would be the
      // policy of the first load and of no reload after it.
      res.writeHead(304, { ETag: etag, 'Content-Security-Policy': ui.csp });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      ETag: etag,
      'Content-Security-Policy': ui.csp,
    });
    res.end(ui.body);
    return;
  }

  if (url.pathname === '/api/observer-setup') {
    const headers = { 'Cache-Control': 'no-store' };
    if (process.env.BRIEFBOARD_SETUP_UI !== '1' || !ownerStorageRequest(req) ||
        req.method !== 'GET' || url.search || req.headers['x-briefboard-check'] !== 'codex') {
      return json(res, 403, { status: 'unavailable' }, headers);
    }
    const { observerSetup } = require('./observer-setup');
    return json(res, 200, { status: observerSetup(require('node:os').homedir()) }, headers);
  }

  if (['/api/storage', '/api/storage/alerts', '/api/storage/refresh', '/api/storage/cancel'].includes(url.pathname) ||
      CLEANUP_ROUTES.has(url.pathname) || STORAGE_POLICY_ROUTES.has(url.pathname)) {
    storageRequest(req, res, url.pathname);
    return;
  }

  if (url.pathname === '/api/agents') {
    agentRequest(req, res, url);
    return;
  }

  if (url.pathname === '/api/insights/consent') {
    consentRequest(req, res, url);
    return;
  }

  if (INSIGHTS_ROUTES.has(url.pathname)) {
    insightsRequest(req, res, url);
    return;
  }

  if (url.pathname === '/api/board') {
    if (packageVersion) res.setHeader('X-BriefBoard-Version', packageVersion);
    let stats;
    try {
      stats = boardStats();
    } catch {
      json(res, 200, missingBacklogBody());
      return;
    }
    // Derived from mtime+size alone, so a matching If-None-Match short-circuits
    // to 304 without reading or parsing the files.
    const etag = boardEtag(stats);
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag });
      res.end();
      return;
    }
    let body;
    try {
      body = refreshBoard(stats).json;
    } catch {
      // File vanished between statSync and readFileSync (or became unreadable).
      json(res, 200, missingBacklogBody());
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ETag: etag });
    res.end(body);
    return;
  }

  // Deliberately uncached, and deliberately not part of /api/board: session
  // state changes while doc/backlog.md does not, so it must not sit behind that
  // response's mtime+size ETag.
  if (url.pathname === '/api/sessions') {
    json(
      res,
      200,
      // The per-task sums ride along with the records they are made of (T-0116):
      // they change on exactly the same events, and a second endpoint would only
      // give the board a second way to be out of date with itself. The
      // watchdog's findings travel here for that same reason (T-0159) — they are
      // made of these records and of git, and both move while doc/backlog.md
      // does not.
      { sessions: sessionRunner.list(), costs: sessionRunner.costs(), watchdog: watchdog.state() },
      { 'Cache-Control': 'no-store' }
    );
    return;
  }

  // Asked when a card that can still be closed is opened or rechecked, never on
  // the board's own repaint: git state does not change when the backlog does,
  // and a check per SSE frame would run git for every open tab (T-0148).
  const gitMatch = url.pathname.match(GIT_STATE_RE);
  if (gitMatch) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    gitOps.inspect(gitMatch[1]).then(
      (state) => json(res, 200, { id: gitMatch[1], ...state }, { 'Cache-Control': 'no-store' }),
      (e) => failRequest(res, e)
    ).catch((e) => answerUnhandledThrow(req, res, e));
    return;
  }

  const sessionMatch = url.pathname.match(SESSION_ACTION_RE);
  if (sessionMatch) {
    const id = sessionMatch[1];
    if (sessionMatch[2] === 'log') {
      const tail = sessionRunner.readLogTail(id);
      if (!tail.ok) {
        // Three answers, because the three are three different facts and a
        // reader has to be able to act on which one it got (T-0388). "There is
        // no log" is 404 like the session that does not exist; "that path is not
        // ours to serve" is a refusal — the session is known, its log was found
        // to sit outside the directory this board writes session logs into, and
        // nothing about the file is reported, not even whether it exists.
        if (tail.reason === 'foreign-log') {
          json(
            res,
            403,
            {
              error:
                `the session record for ${id} names a log outside this project's session ` +
                'directory; the board does not serve it',
            },
            { 'Cache-Control': 'no-store' }
          );
          return;
        }
        const error =
          tail.reason === 'no-session'
            ? `no agent session is known for ${id}`
            : `the session log for ${id} is no longer on disk`;
        json(res, 404, { error }, { 'Cache-Control': 'no-store' });
        return;
      }
      // text/plain, never HTML: the bytes below were written by a process
      // briefboard does not control.
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Log-Total-Bytes': String(tail.totalBytes),
        'X-Log-Truncated': tail.truncated ? '1' : '0',
      });
      res.end(tail.text);
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    if (!sameOrigin(req)) {
      json(res, 403, { error: 'cross-origin request rejected' });
      return;
    }
    const stopped = sessionRunner.stopSession(id);
    if (stopped.stopped) {
      json(res, 200, { ok: true, id });
      return;
    }
    if (stopped.reason === 'no-session') {
      json(res, 404, { error: `no agent session is known for ${id}` });
      return;
    }
    json(res, 409, { error: `the agent session for ${id} is not running` });
    return;
  }

  if (url.pathname.startsWith('/api/brief/')) {
    // decodeURIComponent throws URIError on malformed percent-encoding (a lone
    // "%", "%zz", a truncated UTF-8 escape). Unguarded, that is an
    // unauthenticated one-request DoS: it crashes the whole server.
    let id;
    try {
      id = decodeURIComponent(url.pathname.slice('/api/brief/'.length));
    } catch (e) {
      if (e instanceof URIError) {
        json(res, 400, { error: 'malformed id' });
        return;
      }
      throw e;
    }
    const file = findBriefFile(BRIEF_DIR, id);
    if (!file) {
      json(res, 404, { error: `Brief ${id} not found in doc/brief/` });
      return;
    }
    json(res, 200, { id, file: path.basename(file), markdown: fs.readFileSync(file, 'utf8') });
    return;
  }

  if (url.pathname === '/api/task') {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    // Before reading a single byte of the body.
    if (!sameOrigin(req)) {
      json(res, 403, { error: 'cross-origin request rejected' });
      return;
    }
    if (!jsonContentType(res, req)) return;
    handleCreateTask(req, res);
    return;
  }

  // The external item boundary. It reuses the two guards above rather than
  // asking for an exemption from them: a producer that is a script sends neither
  // Origin nor Referer and passes sameOrigin(), while a page in the user's
  // browser always sends Origin and does not — which is the shape this boundary
  // needs and the reason neither guard is touched (T-0485).
  //
  // The loopback check is this route's own, and it is not redundant with
  // hostAllowed(): under a public bind (AGENTBOARD_HOST) that check is off for
  // every request (T-0407), and an ingestion boundary reachable from the network
  // is a wider trust boundary than this project has accepted. /api/shutdown is
  // guarded the same way for the same reason.
  if (url.pathname === '/api/item') {
    // The read side (T-0489, B-05): READ-ONLY, and it reuses the write route's
    // own loopback guard rather than asking for an exemption. sameOrigin() is
    // deliberately not repeated here — it defends against a browser page making
    // a request that CHANGES something on the caller's behalf (CSRF), and a GET
    // changes nothing; the response itself is unreadable to a cross-origin page
    // regardless, because the browser's own same-origin policy blocks a script
    // on another origin from reading what fetch() returns. /api/board and
    // /api/sessions are GETs with the same shape and carry no sameOrigin() check
    // for the same reason. What still applies is hostAllowed() above (every
    // request) and the loopback check right below, for the same reason the POST
    // guards it: a public bind must not turn this into a network-readable feed.
    if (req.method === 'GET') {
      if (!isLoopbackRemote(req)) {
        json(res, 403, { error: 'items are only served to a loopback address' });
        return;
      }
      // A store that was never written is not this case: readItems() answers an
      // empty list for ENOENT, and that 200 is what lets a Kanban-only project
      // see nothing new anywhere (acceptance gate U2).
      const read = readStoreOrRefuse(res, () => readItems(BACKLOG), 'the item store');
      if (!read) return;
      json(res, 200, { items: read.items, unreadable: read.unreadable }, { 'Cache-Control': 'no-store' });
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    if (!sameOrigin(req)) {
      json(res, 403, { error: 'cross-origin request rejected' });
      return;
    }
    if (!isLoopbackRemote(req)) {
      json(res, 403, { error: 'items are only accepted from a loopback address' });
      return;
    }
    if (!jsonContentType(res, req)) return;
    handleSubmitItem(req, res);
    return;
  }

  // The durable human decision (T-0509), guarded exactly the way /api/item above
  // is and asking for no exemption from any of it: the same loopback check on
  // both methods, sameOrigin() on the write alone — a GET changes nothing, and
  // the reasoning written above the item read route applies here unchanged — and
  // the content type checked before a byte of the body is read.
  if (url.pathname === '/api/decision') {
    if (req.method === 'GET') {
      if (!isLoopbackRemote(req)) {
        json(res, 403, { error: 'decisions are only served to a loopback address' });
        return;
      }
      const read = readStoreOrRefuse(res, () => readDecisions(BACKLOG), 'the decision store');
      if (!read) return;
      json(res, 200, { decisions: read.decisions, unreadable: read.unreadable }, { 'Cache-Control': 'no-store' });
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    if (!sameOrigin(req)) {
      json(res, 403, { error: 'cross-origin request rejected' });
      return;
    }
    if (!isLoopbackRemote(req)) {
      json(res, 403, { error: 'decisions are only accepted from a loopback address' });
      return;
    }
    if (!jsonContentType(res, req)) return;
    handleRecordDecision(req, res);
    return;
  }

  const actionMatch = url.pathname.match(TASK_ACTION_RE);
  if (actionMatch) {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    // Before touching the file (drive-by CSRF).
    if (!sameOrigin(req)) {
      json(res, 403, { error: 'cross-origin request rejected' });
      return;
    }
    // Only the BODY_ACTIONS carry a body; the others take none, and
    // demanding a Content-Type from a request that has nothing to declare would
    // break the callers they already have.
    if (BODY_ACTIONS.includes(actionMatch[2]) && !jsonContentType(res, req)) return;
    TASK_ACTIONS[actionMatch[2]](req, res, actionMatch[1]);
    return;
  }

  // The board's own exit button (T-0082). Two guards, not one: sameOrigin()
  // stops a page in the user's browser, and the loopback check stops the network
  // — under a public bind (AGENTBOARD_HOST) a curl from any machine would
  // otherwise kill someone else's board.
  if (url.pathname === '/api/shutdown') {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    if (!sameOrigin(req)) {
      json(res, 403, { error: 'cross-origin request rejected' });
      return;
    }
    if (!isLoopbackRemote(req)) {
      json(res, 403, { error: 'shutdown is only accepted from a loopback address' });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
    // Ordering matters: leaving before the answer is on the wire shows the
    // caller a dropped connection instead of its 200, and the open tabs would
    // then sit in "reconnecting…" rather than saying the board was stopped.
    res.end(JSON.stringify({ ok: true }), () => {
      broadcastShutdown();
      stopBoard(0, true);
    });
    return;
  }

  if (url.pathname === '/events') {
    if (clients.size >= MAX_SSE_CLIENTS) {
      json(res, 503, { error: 'too many SSE clients' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('data: connected\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  res.writeHead(404);
  res.end('not found');
};

// ---------- the request boundary (T-0552) ----------
//
// A synchronous throw out of the routing above used to write NO response at
// all. `process.on('uncaughtException')` below only logged it, and the socket
// then sat until Node gave up on the request — requestTimeout (20 s, set in
// createBoardServer) enforced on connectionsCheckingInterval's 30 s sweep, so
// anywhere in 20–50 s — at which point the clientError handler wrote an
// `HTTP/1.1 400 Bad Request` with a ZERO-LENGTH body. Measured against a stock
// http.Server carrying this file's two settings and a handler that throws, with
// the sweep shortened to 250 ms: `status 400 | body 0 bytes | waited 20079 ms`.
// A real board with an unreadable doc/items.md took 28533 ms (T-0548), of which
// the failing read was under a millisecond.
//
// T-0548's fix was per-route; this mechanism is not, so this is the last resort
// under all of them. It is a BOUNDARY and not a router: it decides nothing
// about any route, and answers only what is still answerable — which is what
// `res` already knows.
const UNHANDLED_THROW_ANSWER =
  'the board hit an unexpected error while handling this request; the server log says what it was';

function answerUnhandledThrow(req, res, err) {
  // The full diagnostic goes here and only here. What crosses the boundary is a
  // sentence and a status: the message, the stack and the path belong to this
  // process, and a caller who cannot act on them has no business reading them.
  // The route is not given a refusal code either — doc/producer-contract.md's
  // sets are refusals a producer can REPAIR, and an unanticipated throw is not
  // one of them (the same reasoning that gave T-0548 a set of its own rather
  // than a borrowed member of theirs).
  console.error(`unhandled throw while answering ${req.method} ${req.url}:`, err);
  try {
    if (res.writableEnded) return; // complete already; the throw came after it
    // A response has BEGUN. /events and the shutdown stream have written their
    // headers before doing anything else, and the status line they sent is
    // spent: it cannot be corrected, and a writeHead here would throw
    // ERR_HTTP_HEADERS_SENT *inside the error handler*, turning a recoverable
    // stream into a second and worse failure. So the stream is ended — the one
    // thing its reader can see and act on — and no second status is written.
    if (res.headersSent) {
      res.end();
      return;
    }
    // Nothing has gone out, so this is a whole answer. Connection: close for
    // the reason the 413 in handleCreateTask closes: a throw can happen while
    // the client is still sending, and a body left unread would be parsed as
    // the next request on a kept-alive connection.
    json(res, 500, { error: UNHANDLED_THROW_ANSWER }, { 'Cache-Control': 'no-store', Connection: 'close' });
  } catch (e) {
    // Only a socket already broken under the response reaches here. There is
    // nothing left to answer with, so the connection goes — rather than a
    // second throw leaving the request unanswered, which is the very thing this
    // exists to stop.
    console.error('the request boundary could not answer; dropping the connection:', e);
    res.destroy();
  }
}

const handleRequest = (req, res) => {
  try {
    routeRequest(req, res);
  } catch (err) {
    answerUnhandledThrow(req, res, err);
  }
};

// A public bind holds localhost with extra sockets of its own (T-0133), and one
// of them answering differently from the main socket would be a worse bug than
// the one it prevents — so every listening socket is built here.
function createBoardServer() {
  const board = http.createServer(handleRequest);
  // Bad HTTP framing is rejected by Node's parser before the request handler
  // runs, and by default it just destroys the socket. Log it so a flood of
  // garbage requests is at least visible.
  //
  // The one thing that reaches this handler and is NOT garbage: a socket the
  // peer opened and dropped, which Node reports here as `read ECONNRESET` on an
  // already-destroyed socket (T-0248). Chrome's speculative preconnect does it
  // on an ordinary visit, so the healthy log of a board someone merely looked at
  // carried two of these and nothing else — alarming the reader and diluting the
  // very signal the line exists to raise. Both halves are checked, so an
  // ECONNRESET on a socket still worth answering would still be reported.
  board.on('clientError', (err, socket) => {
    const dropped = err.code === 'ECONNRESET' && !(socket && socket.writable);
    if (!dropped) console.error(`clientError: ${err.message}`);
    if (socket && socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  // Slowloris hardening. These bound how long a request may take to ARRIVE, so
  // they never cut off an already-accepted long-lived SSE response.
  //
  // Neither is enforced the moment it expires: Node checks the open connections
  // on server.connectionsCheckingInterval (30s by default), so a client that
  // sends its headers and then stalls is held for 10-40s, not 10. Measured on a
  // raw socket that stalls forever (T-0190, twice): the board let go at 29873ms
  // and at 27697ms, a stock http.Server carrying the same two numbers at
  // 30014ms and 32319ms. The board is exactly stock here; neither is the 10s the
  // constant reads as.
  //
  // The interval is deliberately left alone. What these buy is that a stalled
  // connection cannot live forever, and that holds at 30s; sweeping a loopback
  // board's handful of sockets six times as often would tighten a number nothing
  // depends on.
  board.headersTimeout = 10_000;
  board.requestTimeout = 20_000;
  return board;
}

const server = createBoardServer();

// Defence in depth UNDER the request boundary above, for what that boundary
// cannot see: an asynchronous rejection in a route's `.then`, a throw from a
// timer or a stream callback. Any of them would otherwise kill the process —
// and every connected client with it — over a single bad request.
//
// The sentence it prints was false and is the other half of T-0552. It read
// "request handler kept running", which is true of the PROCESS and was false of
// the REQUEST: nothing had answered it, and nothing would for 20–50 s. A
// synchronous throw out of routing is now answered at the boundary and never
// reaches here, so what does reach here belongs either to no request at all or
// to one this handler cannot reach — and in the second case the client is still
// waiting, which is what the line now says rather than denies. Measured for the
// asynchronous half, and the reason it is not overclaimed here: T-0553.
process.on('uncaughtException', (err) => {
  console.error('uncaughtException (the PROCESS kept running; a request may have been left unanswered):', err);
});

// How long the exit-button path gives open sockets to go away. A board that was
// asked to stop and did not is a worse outcome than a socket closed under a
// client, so a keep-alive connection that never drains cannot hold the process.
const SHUTDOWN_CLOSE_MS = 1000;

// The single exit path — Ctrl+C, SIGTERM and POST /api/shutdown all end here, so
// no agent session outlives the board however it was stopped. Non-detached
// children are already killed with this process on Windows (libuv puts them in a
// job object — verified), but on POSIX a killed parent leaves them running, so
// kill them explicitly.
//
// `drain` waits for the listener to close, up to SHUTDOWN_CLOSE_MS; a signal
// does not wait at all, because the sessions are dead and Ctrl+C should end the
// process now.
//
// Every socket is closed, not just the main one: a public bind also holds
// localhost (T-0133), and a listener left open keeps the port taken after the
// process is gone — which reads as a fresh "port in use" bug.
let listeners = [server];
let shuttingDown = false;
function stopBoard(code, drain) {
  if (shuttingDown) return;
  shuttingDown = true;
  watchdog.stop();
  storage.stop();
  storageHistory.stop();
  storageCleanup.stop();
  // Before anything that can take time: from here on this board is going, and a
  // trace outliving the decision is the one thing that would make a reader
  // announce a board nobody can reach (T-0186).
  removeBoardTrace(PROJECT);
  sessionRunner.shutdown();
  if (!drain) {
    for (const socket of listeners) socket.close();
    process.exit(code);
  }
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    process.exit(code);
  };
  setTimeout(leave, SHUTDOWN_CLOSE_MS).unref();
  let pending = listeners.length;
  for (const socket of listeners) {
    socket.close(() => {
      if (--pending === 0) leave();
    });
  }
}
process.on('SIGINT', () => stopBoard(130, false));
process.on('SIGTERM', () => stopBoard(0, false));

// Supervised like the brief watcher, and it is the half that had nothing at
// all: this handle was discarded on the line that made it, so a doc/ watcher
// that died could not even be closed, let alone replaced — and no doc/ event
// meant no ensureBriefWatch() either, taking both watchers down together.
supervisedWatch(DOC_DIR, onDocEvent, { onReattach: onDocEvent });
ensureBriefWatch();

// Read the backlog once before serving, so the first change already has a
// previous state to be diffed against and the first page load hits a warm cache.
try {
  refreshBoard(boardStats());
} catch {
  /* no backlog yet; the first request or event establishes the baseline */
}

// The first look, before anyone opens a tab: the discrepancies worth catching
// were created while the board was NOT running (T-0159), so a board that only
// checked on the next event would stay quiet about exactly those.
watchdog.schedule();

listenWithFallback(server, HOST, PORTS, { createServer: createBoardServer }).then(
  (addr) => {
    listeners = [server, ...addr.loopbackServers];
    storageCleanup.start();
    // The mark other processes read (T-0186), written before the first line of
    // the banner: from here the board is reachable, and until the file is there
    // nothing outside can tell. Swept first, so a board killed hard leaves at
    // most its own dead file behind.
    let trace = '';
    try {
      sweepBoardTraces(PROJECT);
      trace = writeBoardTrace(PROJECT, {
        port: addr.port,
        host: addr.address,
        installRoot: ROOT,
      }).file;
    } catch (e) {
      // Said out loud rather than swallowed: a board with no trace is invisible
      // to `task.mjs archive` and to anything else that asks.
      console.warn(`WARNING: could not write the board trace: ${e.message}`);
    }
    if (isLoopbackHost(HOST)) {
      void refreshStoragePolicy().then(() => { if (storage.snapshot().configured) storage.start(); });
    }
    // Every port here is the one actually bound: with the fallback in play the
    // requested port is routinely not the one serving.
    console.log(`briefboard: http://${HOST}:${addr.port}`);
    console.log(`project:    ${PROJECT_NAME}`);
    console.log(`bound:      ${addr.address}:${addr.port}`);
    // The directory, not one file in it (T-0187): the watcher is on doc/ as a
    // whole, so the archive fires it exactly like the backlog does, and
    // doc/brief/ has a watcher of its own. Naming backlog.md alone told a reader
    // the archive was not followed — the wrong conclusion, and reached at
    // exactly the moment they had just archived something.
    console.log(`watching:   ${DOC_DIR} (backlog.md, backlog-archive.md, brief/)`);
    console.log(`trace:      ${trace || 'none (see the warning above)'}`);
    console.log(
      sessionRunner.enabled
        ? `sessions:   on (max ${sessionRunner.maxSessions}, logs in ${sessionRunner.logDir})`
        : `sessions:   off (${sessionRunner.disabledReason})`
    );
    console.log(
      sessionRunner.workerEnabled
        ? 'worker:     on (isolated in .briefboard/worktrees/T-NNNN)'
        : `worker:     off (${sessionRunner.workerDisabledReason})`
    );
    console.log(
      sessionRunner.orchestratorEnabled
        ? 'review:     on (in the project directory, writes a verdict, sets no status)'
        : `review:     off (${sessionRunner.orchestratorDisabledReason})`
    );
    console.log(
      watchdog.enabled
        ? `watchdog:   on (git asked at most every ${watchdog.intervalMs}ms, three calls)`
        : `watchdog:   off (${WATCHDOG_INTERVAL_ENV}=off)`
    );
    // Printed only when there is something to print. Every other line above
    // reports a feature the board has either way; this one reports a layer that
    // is absent unless configured, and an `off (...)` line for it would put a
    // permanent notice about an unbuilt feature in front of every board that
    // will never want one. Nothing is called here either — the line says what is
    // configured, not whether it answers, because a probe at start-up is a
    // request a board with no caller has no business making.
    if (model.configured) {
      console.log(
        `model:      ${model.model} at ${model.baseUrl} ` +
          `(one call may take ${model.timeoutMs}ms; nothing calls it yet)`
      );
    }
    // Printed before the exposure warning below and never together with it: this
    // one says the board stayed on loopback, that one says it did not.
    if (HOST_IGNORED) {
      console.log(
        `note:       HOST=${HOST_IGNORED} is set and briefboard does not read it — a name the ` +
          'environment sets for other reasons must not move the board off loopback. ' +
          `The board is on ${HOST}; set AGENTBOARD_HOST if you meant to bind elsewhere.`
      );
    }
    if (!isLoopbackHost(HOST)) {
      console.warn(
        `WARNING: bound to non-loopback host ${HOST} — the board and its writing ` +
          'endpoints (create a task, cancel it, move it to open, start it, answer its ' +
          'session) are exposed to the network with no authentication, and any Host ' +
          'header is accepted, because the names this machine answers to are not ' +
          'knowable here.'
      );
    }
    // Only an explicitly requested port gets here shadowed; a scan skips such a
    // candidate instead (server/listen.js).
    if (addr.loopbackShadowedBy.length) {
      console.warn(loopbackShadowMessage(addr.port, addr.loopbackShadowedBy, addr.loopbackHeldOn));
    }
  },
  (err) => {
    console.error(`briefboard: cannot listen on ${HOST}: ${err.message}`);
    if (err.code === 'EADDRINUSE' && PORT_EXPLICIT) {
      console.error('PORT was set explicitly, so the board does not move to another port.');
    }
    process.exit(1);
  }
);
