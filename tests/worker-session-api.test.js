'use strict';

// Integration tests for the worker session behind POST /api/task/:id/start
// (T-0084): the board's own drop from Ready into In Progress starts an agent
// that writes code, so it runs its own command template and is isolated in a git
// worktree (T-0091) — while the briefing session behind /open keeps running in
// the shared checkout with its own template.
//
// Each test spawns a real `node server/server.js` against a throwaway
// AGENTBOARD_ROOT which is its own git repository, so the real project is never
// touched and no git command runs outside the temp directory. No test ever runs
// a real agent: the command is always a short `node -e ...`.
// Run with: npm test  (or: node --test tests/**/*.test.js)

require('./helpers/env.js');
const { SPAWN_WAIT_BUDGET_MS, waitFor } = require('./helpers/wait.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// `fetch` shadows the global one on purpose: bounded, so no request here can
// hang the run (T-0124).
const { fetch, SESSION_START_TIMEOUT_MS } = require('./helpers/bounded.js');
// A failing assertion here says what the board answered — code and body (T-0134).
const { readJson, answerOf } = require('./helpers/response.js');
const { startBoard } = require('./helpers/board.js');
// The FILE two boards share, read as the product reads it: a record another
// board wrote is the fixture of the tests below, and a hand-written one would
// prove nothing about what a second board actually leaves behind (T-0390).
const { readSessionRegistry } = require('../server/sessions.js');
const { removeTree } = require('./helpers/rm.js');
const { tempDir } = require('./helpers/tmp.js');

// ---------- fixture helpers ----------

function backlogWithReadyTask() {
  return [
    '# Backlog\n',
    '## T-0011 · Major · Backlog task',
    '- type: feature',
    '- status: backlog',
    '- created: 2026-01-01 00:00:00',
    '- closed: —',
    '- briefs: ',
    '',
    '## T-0013 · Major · Ready task',
    '- type: feature',
    '- status: ready',
    '- created: 2026-01-01 00:00:00',
    '- closed: —',
    '- briefs: T-0013-01',
    '',
  ].join('\n');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

const activeServers = [];
const activeRoots = [];

// A plain (non-git) project root, so the isolation refusal can be exercised too.
function makeRoot(backlog = backlogWithReadyTask()) {
  const root = tempDir('briefboard-worker-api-test-');
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), backlog);
  activeRoots.push(root);
  return root;
}

// The same root turned into a repository with one commit, `.briefboard/`
// ignored exactly as in a real project.
function makeRepoRoot(backlog) {
  const root = makeRoot(backlog);
  git(['init'], root);
  git(['config', 'user.email', 'test@briefboard.invalid'], root);
  git(['config', 'user.name', 'briefboard test'], root);
  git(['config', 'commit.gpgsign', 'false'], root);
  fs.writeFileSync(path.join(root, '.gitignore'), '.briefboard/\n');
  git(['add', '.'], root);
  git(['commit', '-m', 'init'], root);
  return root;
}

// Logs only: registry.json shares the directory with them (T-0102).
function sessionLogs(root) {
  const dir = path.join(root, '.briefboard', 'sessions');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.log')) : [];
}

function readSessionLogs(root) {
  const dir = path.join(root, '.briefboard', 'sessions');
  return sessionLogs(root)
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('\n');
}

// A value the session printed is ONE complete line of the log, never the whole
// file, and what a wait waits for is that line rather than any bytes at all: the
// runner appends its own [briefboard] lines to the same log once the session
// exits (T-0109), so reading the file as a path was green only until they landed
// — a race, not a passing test (T-0120).
function firstSessionLine(root) {
  const text = readSessionLogs(root);
  const end = text.indexOf('\n');
  return end === -1 ? '' : text.slice(0, end).trim();
}

function hasSessionLine(root) {
  const line = firstSessionLine(root);
  return line !== '' && !line.startsWith('[briefboard]');
}

const EMPTY_RUN_HINT = /\[briefboard\] this session ended without changing/;

function worktreePath(root, taskId) {
  return path.join(root, '.briefboard', 'worktrees', taskId);
}

function backlogText(root) {
  return fs.readFileSync(path.join(root, 'doc', 'backlog.md'), 'utf8');
}

// Double quotes so a node path containing spaces survives the argv split; the
// -e scripts below therefore use single quotes only.
function q(value) {
  return `"${value}"`;
}

function nodeCmd(script) {
  return `${q(process.execPath)} -e ${q(script)}`;
}

const PRINT_CWD = nodeCmd('console.log(process.cwd())');

const CLI_PATH = path.join(__dirname, '..', 'tools', 'task.mjs');

/**
 * Runs the CLI against the shared backlog of `root`, as an agent would. The
 * budget is the caller's: a `show` is a file read, while `rework` waits for the
 * board to finish a `git worktree add` and is bounded by what that request was
 * measured at (SESSION_START_TIMEOUT_MS, T-0223).
 */
function cli(root, args, timeoutMs = SPAWN_WAIT_BUDGET_MS) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: { ...process.env, AGENTBOARD_ROOT: root },
    encoding: 'utf8',
    timeout: timeoutMs,
  });
}

/** The same call where a failure is the fixture breaking, not the assertion. */
function cliOk(root, args) {
  const res = cli(root, args);
  if (res.status !== 0) throw new Error(`task.mjs ${args.join(' ')}: ${res.stderr || res.stdout}`);
  return res;
}

/** The task's status as the CLI reads it out of the shared backlog. */
function statusOf(root, id = 'T-0013') {
  const res = cli(root, ['show', id]);
  if (res.status !== 0) throw new Error(`task.mjs show ${id}: ${res.stderr || res.stdout}`);
  return JSON.parse(res.stdout).status;
}

function setStatus(root, id, status) {
  const res = cli(root, ['status', id, status]);
  if (res.status !== 0) throw new Error(`task.mjs status ${id} ${status}: ${res.stderr || res.stdout}`);
}

async function startServer(root, extraEnv = {}) {
  const server = await startBoard(root, extraEnv);
  activeServers.push(server);
  return server;
}

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
  while (activeRoots.length) await removeTree(activeRoots.pop());
});

// This request does not merely start a process: it runs `git worktree add`
// first, and only answers once a whole checkout has been written. The board
// gives that call two minutes of its own for exactly that reason (T-0171), so
// the 20 s default deadline of helpers/bounded.js is tighter than what the
// product considers healthy — under four concurrent suites the request came back
// after more than 20 s in 2 of 4 runs and the test failed on its own client's
// clock, with the board still working. Timed afterwards over 24 of these
// requests under the same load: 9.5 s median, 15.7 s worst, which is what the
// 30 s of SPAWN_WAIT_BUDGET_MS was chosen against.
//
// T-0223 measured it again on a machine loaded the same way but carrying a
// bigger suite, and the worst case had grown into the budget: of 9268 requests
// in four concurrent runs, the 21 slowest included this one at 29.0 s three
// times — one hiccup short of failing, and 20 of those 21 were this endpoint.
// So the budget is now named after what it bounds and is twice that worst case,
// while still ending well inside the two minutes the board itself allows: a
// board that has genuinely stopped answering fails the test, it does not hang it.
function start(server, id = 'T-0013') {
  return fetch(server.baseUrl + `/api/task/${id}/start`, {
    method: 'POST',
    timeoutMs: SESSION_START_TIMEOUT_MS,
  });
}

function open(server, id = 'T-0011') {
  return fetch(server.baseUrl + `/api/task/${id}/open`, { method: 'POST' });
}

// ---------- the worker session ----------

describe('POST /api/task/:id/start with BRIEFBOARD_WORKER_CMD', () => {
  it('guards an explicit heavy worker before artifacts, preserves rollback, and consumes only one local claim', {
    skip: !['linux', 'win32'].includes(process.platform) && 'requires a supported local fixture filesystem',
  }, async t => {
    const home = fs.realpathSync(tempDir('briefboard-heavy-policy-home-'));
    const card = (id, status, profile, round = '') => [
      `## ${id} · Major · Synthetic task`, '- type: feature', `- status: ${status}`,
      '- created: 2026-01-01 00:00:00', '- closed: —', `- briefs: ${id}-01`,
      profile ? `- profile: ${profile}` : '', round, '',
    ].filter((line, index) => line || index === 8).join('\n');
    const root = makeRepoRoot('# Backlog\n\n' + [
      card('T-0013', 'ready', 'heavy'), card('T-0014', 'ready', ''),
      card('T-0015', 'review', 'heavy', '- reworked: 2'), card('T-0016', 'in_progress', 'heavy'),
    ].join('\n\n') + '\n');
    git(['branch', 'task/T-0015'], root);
    git(['branch', 'task/T-0016'], root);
    const server = await startServer(root, { BRIEFBOARD_HOME: home, BRIEFBOARD_WORKER_CMD: PRINT_CWD, BRIEFBOARD_PROFILES: 'heavy,normal' });
    const settings = () => fetch(server.baseUrl + '/api/storage/settings').then(readJson);
    async function post(route, data = {}) {
      return fetch(server.baseUrl + route, { method: 'POST', timeoutMs: SESSION_START_TIMEOUT_MS,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    }
    const defaults = await settings();
    const save = await post('/api/storage/settings/save', { scope: 'global', revision: defaults.revision,
      values: { warningGiB: 1000000, criticalGiB: 1000000, heavyProfiles: ['heavy'] } });
    if (process.platform === 'win32' && save.status === 409) {
      assert.equal((await readJson(save)).reason, 'storage-policy-held');
      assert.equal((await settings()).revision, defaults.revision);
      assert.equal(sessionLogs(root).length, 0);
      t.diagnostic('Native Windows authority held this one synthetic settings directory');
      return;
    }
    assert.equal(save.status, 200, JSON.stringify(await save.clone().json()));
    await readJson(save);
    const rejectedRework = await readJson(await post('/api/task/T-0015/rework'));
    assert.equal(rejectedRework.session, 'storage-critical');
    assert.equal(rejectedRework.rolledBack, true);
    const reviewed = JSON.parse(cliOk(root, ['show', 'T-0015']).stdout);
    assert.equal(reviewed.status, 'review');
    assert.equal(reviewed.reworked, 2);
    const rejectedResume = await readJson(await post('/api/task/T-0016/resume'));
    assert.equal(rejectedResume.session, 'storage-critical');
    assert.equal(rejectedResume.status, 'in_progress');
    assert.equal(Object.hasOwn(rejectedResume, 'rolledBack'), false);
    const rejectedStart = await readJson(await start(server));
    assert.equal(rejectedStart.session, 'storage-critical');
    assert.equal(rejectedStart.rolledBack, true);
    assert.equal(statusOf(root), 'ready');
    assert.equal(fs.existsSync(worktreePath(root, 'T-0013')), false);
    assert.equal(fs.existsSync(worktreePath(root, 'T-0015')), false);
    assert.equal(fs.existsSync(worktreePath(root, 'T-0016')), false);
    assert.deepEqual(sessionLogs(root), []);
    const { refusal } = await settings();
    assert.equal(refusal.taskId, 'T-0013');
    assert.equal(refusal.profile, 'heavy');
    const override = await post('/api/storage/override', { id: refusal.id });
    assert.equal(override.status, 200);
    assert.equal((await readJson(override)).refusal.overrideReady, true);
    assert.equal((await readJson(await start(server, 'T-0014'))).session, 'started');
    assert.equal((await settings()).refusal.overrideReady, true, 'implicit default must not consume the grant');
    assert.equal((await readJson(await start(server))).session, 'started');
    assert.equal((await settings()).refusal, null);
    const repeat = await post('/api/storage/override', { id: refusal.id });
    assert.equal(repeat.status, 409);
    assert.equal((await readJson(repeat)).reason, 'storage-override-expired');
    await waitFor(() => readSessionLogs(root).split('\n').filter(line => line.includes('worktrees')).length >= 2,
      undefined, 'both authorized fixture workers to print from their isolated worktrees');
  });

  it('starts the session inside its own git worktree, on branch task/T-NNNN', async () => {
    const root = makeRepoRoot();
    const beforeHead = git(['rev-parse', 'HEAD'], root);
    const beforeBranch = git(['branch', '--show-current'], root);
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });

    const data = await readJson(await start(server));

    assert.strictEqual(data.status, 'in_progress', answerOf(data));
    assert.strictEqual(data.session, 'started', answerOf(data));
    await waitFor(() => hasSessionLine(root), SPAWN_WAIT_BUDGET_MS, 'the session cwd line');

    const tree = worktreePath(root, 'T-0013');
    assert.strictEqual(fs.realpathSync(firstSessionLine(root)), fs.realpathSync(tree));
    assert.strictEqual(git(['branch', '--show-current'], tree), 'task/T-0013');
    // The shared checkout keeps its own HEAD and branch (T-0064).
    assert.strictEqual(git(['rev-parse', 'HEAD'], root), beforeHead);
    assert.strictEqual(git(['branch', '--show-current'], root), beforeBranch);
  });

  // The other order of the same two writes, forced instead of waited for: the
  // hint is already in the log when the cwd is read. Both orders are green only
  // if the assertion takes a line rather than the file (T-0120).
  it('the cwd is still readable once the empty-run hint has been appended', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });

    assert.strictEqual((await readJson(await start(server))).session, 'started');
    await waitFor(() => EMPTY_RUN_HINT.test(readSessionLogs(root)), SPAWN_WAIT_BUDGET_MS, 'the empty-run hint');

    assert.strictEqual(
      fs.realpathSync(firstSessionLine(root)),
      fs.realpathSync(worktreePath(root, 'T-0013'))
    );
  });

  it('runs the worker template, never the briefing one', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_SESSION_CMD: nodeCmd("console.log('BRIEFING {id}')"),
      BRIEFBOARD_WORKER_CMD: nodeCmd("console.log('implementing {id}')"),
    });

    const data = await readJson(await start(server));

    assert.strictEqual(data.session, 'started', answerOf(data));
    await waitFor(() => /implementing T-0013/.test(readSessionLogs(root)), SPAWN_WAIT_BUDGET_MS, 'the worker output');
    assert.doesNotMatch(readSessionLogs(root), /BRIEFING/);
  });

  it('/api/board reports the two commands apart', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });

    const data = await readJson(await fetch(server.baseUrl + '/api/board'));

    assert.deepStrictEqual(data.sessions, {
      enabled: false,
      worker: true,
      orchestrator: false,
      profiles: [],
      // Neither template can take a profile — this one has no {profile} in it,
      // the other is not configured at all (T-0121).
      profileUsedBy: { briefing: false, worker: false, orchestrator: false },
    });
  });

  it('the command is never taken from the request body', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: nodeCmd("console.log('configured {id}')"),
    });

    const res = await fetch(server.baseUrl + '/api/task/T-0013/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: nodeCmd("console.log('INJECTED')"), cmd: 'whoami' }),
      timeoutMs: SESSION_START_TIMEOUT_MS, // a worktree is created inside it — see start()
    });
    const data = await readJson(res);

    assert.strictEqual(data.session, 'started', answerOf(data));
    await waitFor(() => /configured T-0013/.test(readSessionLogs(root)), SPAWN_WAIT_BUDGET_MS, 'the configured command');
    assert.doesNotMatch(readSessionLogs(root), /INJECTED/);
  });
});

// ---------- every refusal names its class (T-0323) ----------
//
// /done and /remove-worktree have always answered a refusal with `{error,
// reason}`; /start and /review sent `{error}` alone, so `tools/task.mjs start`
// told /start's TWO different 409s apart by matching the server's own English.
// The point of these tests is that the field exists for every class the endpoint
// can refuse with — enumerated, not spot-checked on one of them — and that adding
// it broke nothing for a client reading the message.
describe('POST /api/task/:id/start answers every refusal with a machine-readable reason (T-0323)', () => {
  // T-0013 is `ready` and depends on T-0011, which is in `backlog` and therefore
  // unfinished: that is the dependency gate. T-0011 itself is the status gate.
  function backlogWithBlockedTask() {
    return [
      '# Backlog\n',
      '## T-0011 · Major · Backlog task',
      '- type: feature',
      '- status: backlog',
      '- created: 2026-01-01 00:00:00',
      '- closed: —',
      '- briefs: ',
      '',
      '## T-0013 · Major · Ready task',
      '- type: feature',
      '- status: ready',
      '- created: 2026-01-01 00:00:00',
      '- closed: —',
      '- briefs: T-0013-01',
      '- depends: T-0011',
      '',
    ].join('\n');
  }

  // Every class /start can refuse with, in one table. A new refusal added to the
  // endpoint without a row here is the thing this shape is meant to make obvious.
  const REFUSALS = [
    { what: 'an id the board has never heard of', id: 'T-9999', status: 404, reason: 'no-task' },
    { what: 'a task that is not ready', id: 'T-0011', status: 409, reason: 'bad-status' },
    { what: 'a task whose prerequisite is unfinished', id: 'T-0013', status: 409, reason: 'blocked' },
  ];

  for (const refusal of REFUSALS) {
    it(`${refusal.what} is ${refusal.status} with reason ${refusal.reason}`, async () => {
      const root = makeRepoRoot(backlogWithBlockedTask());
      const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });

      const res = await start(server, refusal.id);
      const data = await readJson(res);

      assert.strictEqual(res.status, refusal.status, answerOf(data));
      assert.strictEqual(data.reason, refusal.reason, answerOf(data));
      // The message did not go away when the field arrived: an existing client
      // that reads it, and a person reading the board's answer, both still get a
      // sentence (T-0323).
      assert.ok(data.error, `${refusal.reason} must still say it in words: ${answerOf(data)}`);
    });
  }

  // The two 409s are the whole reason this card exists: same endpoint, same
  // status code, and until `reason` existed only the wording separated them.
  it('the two 409s carry DIFFERENT reasons, which is what the message used to have to do', async () => {
    const root = makeRepoRoot(backlogWithBlockedTask());
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });

    const gate = await readJson(await start(server, 'T-0011'));
    const blocked = await readJson(await start(server, 'T-0013'));

    assert.strictEqual(gate.reason, 'bad-status');
    assert.strictEqual(blocked.reason, 'blocked');
    assert.notStrictEqual(gate.reason, blocked.reason);
    // And the blocked one still names what is holding it, which is the half of
    // the message a reader needs and no reason code can carry.
    assert.match(blocked.error, /T-0011/, answerOf(blocked));
  });

  // The reasons are the CLI's exit-code names, not a parallel vocabulary: a new
  // spelling for a class that already has one is worse than no field at all.
  it('every reason it sends is a key of the exit table the CLI reads', async () => {
    const { BOARD_EXITS } = require('../server/boardstatus.js');
    for (const refusal of REFUSALS) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(BOARD_EXITS, refusal.reason),
        `${refusal.reason} is not in BOARD_EXITS, so the CLI could not map it`
      );
    }
  });

  // A refused start must still write nothing — the field changed the answer, not
  // the behaviour.
  it('a refusal still leaves doc/backlog.md byte-identical', async () => {
    const root = makeRepoRoot(backlogWithBlockedTask());
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    const before = backlogText(root);

    for (const refusal of REFUSALS) await readJson(await start(server, refusal.id));

    assert.strictEqual(backlogText(root), before);
  });
});

// ---------- the transition and the session are reported apart ----------

describe('the ready -> in_progress transition is answered separately from the session', () => {
  it('without BRIEFBOARD_WORKER_CMD the task still moves and nothing is spawned', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_SESSION_CMD: PRINT_CWD });

    const data = await readJson(await start(server));

    assert.strictEqual(data.status, 'in_progress', answerOf(data));
    assert.strictEqual(data.session, 'disabled', answerOf(data));
    assert.match(backlogText(root), /## T-0013[\s\S]*?- status: in_progress/);
    await sleep(200);
    // The sessions directory, not the whole of .briefboard: since T-0186 every
    // board writes its trace under boards/ whether a session runs or not.
    assert.strictEqual(fs.existsSync(path.join(root, '.briefboard', 'sessions')), false);
  });

  // The failure is still a 200 with its own `reason`, and the board is still
  // serving afterwards — what changed with T-0325 is only where the card ends up,
  // which the suite below owns.
  it('a session that cannot start is reported and does not take the board down', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: 'briefboard-no-such-binary-xyz --task {id}',
    });

    const res = await start(server);
    const data = await readJson(res);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(data.session, 'error', answerOf(data));
    const board = await readJson(await fetch(server.baseUrl + '/api/board'));
    assert.strictEqual(board.tasks.find((t) => t.id === 'T-0013').status, 'ready', answerOf(board));
  });

  it('a project that is not a git repository refuses the session with its own reason', async () => {
    const root = makeRoot(); // no git init
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });

    const res = await start(server);
    const data = await readJson(res);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(data.session, 'not-a-repo', answerOf(data));
    await waitFor(
      () => /isolation failed \(not-a-repo\)/.test(readSessionLogs(root)),
      SPAWN_WAIT_BUDGET_MS,
      'the refusal in the session log'
    );
  });
});

// ---------- a dispatch that never reached a session puts the task back (T-0325) ----------
//
// `in_progress` must mean an agent is on the task, not that somebody tried: a
// setup that fails leaves a card nobody is working on and no session to see.
// Every status here is read back through `tools/task.mjs show`, not from the
// response — the response is the thing under test, and a payload agreeing with
// itself proves nothing about the file the board and the next `start` read.
//
// Which failures are exercised: a setup command that exits non-zero, a worktree
// that cannot be created, a worker command the OS refuses to spawn, a run
// profile the board declines, and a setup command that never returns. The last
// one could not be tested when T-0325 wrote these: the budget was a fixed ten
// minutes with nothing feeding it from outside, so the only reachable test was
// one that spent ten minutes proving a ten-minute bound. T-0328 made the budget
// a setting a project sets for its own install command, and the case now costs
// a quarter of a second.
describe('POST /api/task/:id/start rolls the transition back when no session starts', () => {
  const SETUP_FAILS = nodeCmd("console.log('SETUP RAN'); process.exit(3)");
  // Never exits: the install that never ends is what the budget exists for, and
  // it is the only fixture whose ending is the budget rather than the command.
  const SETUP_HANGS = nodeCmd("console.log('SETUP HANGING'); setInterval(function () {}, 1000)");
  // Fails the first time and succeeds the second, told apart by a file it leaves
  // in its own cwd — which is the worktree, so the state survives between the two
  // starts exactly as an interrupted `npm ci` would.
  const SETUP_FAILS_ONCE = nodeCmd(
    "const fs = require('fs');" +
      "if (fs.existsSync('attempted')) { console.log('SETUP OK'); }" +
      " else { fs.writeFileSync('attempted', '1'); console.log('SETUP FAILING'); process.exit(1); }"
  );
  // Hands the test the turn: it announces itself, then fails only once the test
  // says so. No sleep anywhere — the window in which the card is moved is opened
  // and closed by the test, not waited out.
  const SETUP_WAITS_THEN_FAILS = nodeCmd(
    "const fs = require('fs');" +
      "fs.writeFileSync('setup-started', '1');" +
      "const t = setInterval(function () {" +
      " if (fs.existsSync('go')) { clearInterval(t); process.exit(1); } }, 25);"
  );

  it('a setup command that exits non-zero: refused, and the task is ready again', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_FAILS,
    });

    const data = await readJson(await start(server));

    assert.strictEqual(data.session, 'setup-failed', answerOf(data));
    assert.strictEqual(data.rolledBack, true, answerOf(data));
    assert.strictEqual(data.status, 'ready', answerOf(data));
    assert.strictEqual(statusOf(root), 'ready');
    // Requirement 2 of the request, asserted where it is decided: the board
    // registered no session at all, so there is nothing for a human to act on and
    // nothing for `in_progress` to have meant.
    const sessions = await readJson(await fetch(server.baseUrl + '/api/sessions'));
    assert.deepStrictEqual(
      sessions.sessions.filter((s) => s.id === 'T-0013'),
      [],
      answerOf(sessions)
    );
  });

  // T-0325's fifth failure mode, reachable since T-0328 gave the budget a
  // setting. The fixture never exits, so nothing here finishes early and the
  // only thing that can end the request is the budget itself: with the wiring
  // gone the board falls back to ten minutes, and the bounded fetch then FAILS
  // this at SESSION_START_TIMEOUT_MS rather than let the run hang — measured by
  // removing the wiring, 61.3 s against the 2.7 s it costs green.
  it('a setup command that never returns: refused at the budget, and the task is ready again', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_HANGS,
      BRIEFBOARD_SETUP_TIMEOUT_MS: '250',
    });

    const data = await readJson(await start(server));

    assert.strictEqual(data.session, 'setup-timeout', answerOf(data));
    assert.strictEqual(data.rolledBack, true, answerOf(data));
    assert.strictEqual(data.status, 'ready', answerOf(data));
    assert.strictEqual(statusOf(root), 'ready');
    const sessions = await readJson(await fetch(server.baseUrl + '/api/sessions'));
    assert.deepStrictEqual(
      sessions.sessions.filter((s) => s.id === 'T-0013'),
      [],
      answerOf(sessions)
    );
    await waitFor(
      () => /killed after 250 ms/.test(readSessionLogs(root)),
      SPAWN_WAIT_BUDGET_MS,
      'the setup-timeout line naming the budget that was applied'
    );
  });

  it('a worktree that cannot be created: refused, and the task is ready again', async () => {
    const root = makeRoot(); // no git init, so `git worktree add` has nothing to add to
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });

    const data = await readJson(await start(server));

    assert.strictEqual(data.session, 'not-a-repo', answerOf(data));
    assert.strictEqual(data.rolledBack, true, answerOf(data));
    assert.strictEqual(statusOf(root), 'ready');
  });

  it('a worker command that cannot be spawned: refused, and the task is ready again', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: 'briefboard-no-such-binary-xyz --task {id}',
    });

    const data = await readJson(await start(server));

    assert.strictEqual(data.session, 'error', answerOf(data));
    assert.strictEqual(data.rolledBack, true, answerOf(data));
    assert.strictEqual(statusOf(root), 'ready');
  });

  it('a profile the board does not know: refused before anything is prepared, and ready again', async () => {
    const root = makeRepoRoot(
      backlogWithReadyTask().replace('- briefs: T-0013-01', '- briefs: T-0013-01\n- profile: nope')
    );
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_PROFILES: 'fast, slow',
    });

    const data = await readJson(await start(server));

    assert.strictEqual(data.session, 'unknown-profile', answerOf(data));
    assert.strictEqual(data.rolledBack, true, answerOf(data));
    assert.strictEqual(statusOf(root), 'ready');
    assert.strictEqual(fs.existsSync(worktreePath(root, 'T-0013')), false, 'nothing was prepared');
  });

  // /start reads no `elsewhere` and must not (T-0390): its card was `ready`, so a
  // session already running on it — this board's or another's — is a task
  // legitimately taken by an agent, and putting it back to `ready` under a live
  // one is the state this rollback exists to prevent. /rework's card was
  // `review`, where a live session means the dispatch had nothing to do at all.
  //
  // The session here is this board's own briefing one, kept alive across a
  // transition its own card made afterwards — which is how a `ready` task comes
  // to have a session of ours on it at all.
  it("a start that meets a session of this board's own keeps the card, and rolls nothing back", async () => {
    const root = makeRepoRoot(
      backlogWithReadyTask() +
        [
          '## T-0015 · Major · Briefed and being talked about',
          '- type: feature',
          '- status: open',
          '- created: 2026-01-01 00:00:00',
          '- closed: —',
          '- briefs: T-0015-01',
          '',
        ].join('\n')
    );
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SESSION_CMD: LONG_SESSION,
    });
    const briefing = await readJson(
      await fetch(server.baseUrl + '/api/task/T-0015/briefing', { method: 'POST' })
    );
    assert.strictEqual(briefing.session, 'started', answerOf(briefing));
    setStatus(root, 'T-0015', 'ready');

    const data = await readJson(await start(server, 'T-0015'));

    assert.strictEqual(data.session, 'already-running', answerOf(data));
    assert.strictEqual(data.rolledBack, undefined, "a session of our own keeps the card taken");
    assert.strictEqual(statusOf(root, 'T-0015'), 'in_progress');
  });

  // The other half, and not a formality: a rollback that also fired on the happy
  // path would pass every test above and undo every real dispatch.
  it('a start that DOES reach a session leaves the task in_progress, with the session registered', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });

    const data = await readJson(await start(server));

    assert.strictEqual(data.session, 'started', answerOf(data));
    assert.strictEqual(data.status, 'in_progress', answerOf(data));
    assert.strictEqual(data.rolledBack, undefined, 'the happy path attempts no rollback');
    assert.strictEqual(statusOf(root), 'in_progress');
    const sessions = await readJson(await fetch(server.baseUrl + '/api/sessions'));
    assert.ok(
      sessions.sessions.some((s) => s.id === 'T-0013' && s.kind === 'worker'),
      answerOf(sessions)
    );
  });

  it('the setup output is in the session log after the task has been put back', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_FAILS,
    });

    assert.strictEqual((await readJson(await start(server))).rolledBack, true);

    assert.strictEqual(statusOf(root), 'ready');
    await waitFor(() => /SETUP RAN/.test(readSessionLogs(root)), SPAWN_WAIT_BUDGET_MS, 'the setup output');
    assert.match(readSessionLogs(root), /setup failed \(setup-failed\)/);
  });

  // Requirement 7 of the request: the stamp is written only on success, so a
  // failed setup suppresses nothing. The rollback is what makes the retry a
  // retry — from `ready`, through the same endpoint, with no hand-editing.
  it('a retry after a failed setup runs setup again and the task moves for real', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_FAILS_ONCE,
    });

    const first = await readJson(await start(server));
    assert.strictEqual(first.session, 'setup-failed', answerOf(first));
    assert.strictEqual(statusOf(root), 'ready');
    await waitFor(() => /SETUP FAILING/.test(readSessionLogs(root)), SPAWN_WAIT_BUDGET_MS, 'the first setup');
    assert.strictEqual(
      fs.existsSync(path.join(root, '.briefboard', 'worktrees', 'T-0013.setup.json')),
      false,
      'a failed setup leaves no stamp to skip the retry'
    );

    const second = await readJson(await start(server));

    assert.strictEqual(second.session, 'started', answerOf(second));
    assert.strictEqual(second.status, 'in_progress', answerOf(second));
    assert.strictEqual(statusOf(root), 'in_progress');
    await waitFor(() => /SETUP OK/.test(readSessionLogs(root)), SPAWN_WAIT_BUDGET_MS, 'the second setup');
  });

  // A slot held by a session that was never registered would only show on the
  // SECOND failure, and with the cap at one it shows as a different reason.
  it('a failed setup holds no session slot: the cap is never reached by failures', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_FAILS,
      BRIEFBOARD_SESSION_MAX: '1',
    });

    for (const attempt of [1, 2, 3]) {
      const data = await readJson(await start(server));
      assert.strictEqual(data.session, 'setup-failed', `attempt ${attempt}: ${answerOf(data)}`);
      assert.strictEqual(statusOf(root), 'ready', `attempt ${attempt}`);
    }
  });

  // The condition on the rollback, driven rather than reasoned about: the card is
  // moved WHILE the setup runs, in the window the two locked writes leave open,
  // and the repair must then keep its hands off.
  it('a task that moved on while setup ran is left exactly where it was moved to', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_WAITS_THEN_FAILS,
    });
    const tree = worktreePath(root, 'T-0013');

    const pending = start(server);
    await waitFor(
      () => fs.existsSync(path.join(tree, 'setup-started')),
      SPAWN_WAIT_BUDGET_MS,
      'the setup command to announce itself'
    );
    // Exactly what a worker session does when it reaches its briefs before the
    // board has finished answering: a legal transition, made by somebody else.
    setStatus(root, 'T-0013', 'review');
    fs.writeFileSync(path.join(tree, 'go'), '1');

    const data = await readJson(await pending);

    assert.strictEqual(data.session, 'setup-failed', answerOf(data));
    assert.strictEqual(data.rolledBack, false, answerOf(data));
    assert.strictEqual(data.status, 'review', answerOf(data));
    assert.strictEqual(statusOf(root), 'review', 'the later decision outranks the repair');
  });
});

// ---------- the setup budget a project sets for itself (T-0328) ----------

// The value comes straight out of the environment, so the interesting inputs are
// the ones a person types by mistake. `setTimeout` reads '' as 0 and a typo as
// NaN, and both mean "fire now": unnormalized, a mistyped budget would kill
// every setup command on its first tick and refuse every session the board was
// asked to start. So the fallback is not tidiness — it is the difference between
// a typo that is ignored and a typo that turns the feature off.
describe('BRIEFBOARD_SETUP_TIMEOUT_MS bounds the setup command', () => {
  const SETUP_OK = nodeCmd("console.log('SETUP OK')");

  it('a value that is not a positive number leaves the shipped default in place', async () => {
    for (const value of ['', 'ten minutes', '0', '-250']) {
      const root = makeRepoRoot();
      const server = await startServer(root, {
        BRIEFBOARD_WORKER_CMD: PRINT_CWD,
        BRIEFBOARD_SETUP_CMD: SETUP_OK,
        BRIEFBOARD_SETUP_TIMEOUT_MS: value,
      });

      const data = await readJson(await start(server));

      assert.strictEqual(data.session, 'started', `${JSON.stringify(value)}: ${answerOf(data)}`);
      assert.strictEqual(data.status, 'in_progress', answerOf(data));
      await waitFor(
        () => /SETUP OK/.test(readSessionLogs(root)),
        SPAWN_WAIT_BUDGET_MS,
        `the setup output for ${JSON.stringify(value)}`
      );
      assert.doesNotMatch(readSessionLogs(root), /setup-timeout/);
    }
  });

  it('a budget wide enough for the command does not interfere with it', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_OK,
      BRIEFBOARD_SETUP_TIMEOUT_MS: String(SPAWN_WAIT_BUDGET_MS),
    });

    const data = await readJson(await start(server));

    assert.strictEqual(data.session, 'started', answerOf(data));
    await waitFor(() => /SETUP OK/.test(readSessionLogs(root)), SPAWN_WAIT_BUDGET_MS, 'the setup output');
  });
});

// ---------- answering a worker's questions restarts the worker (T-0101) ----------

// A worker session that hits an unclear brief stops and asks in the task
// description, and the task stays in `in_progress`. Answering from the card then
// has to resume THAT session: restarting the briefing kind would re-brief a task
// already under implementation, and it would run in the shared checkout, which
// is the one place a worker must never write.
describe('POST /api/task/:id/answer with restart, on a task in in_progress', () => {
  function backlogWithAskingWorker() {
    return [
      '# Backlog\n',
      '## T-0013 · Major · Worker stopped to ask',
      '- type: feature',
      '- status: in_progress',
      '- created: 2026-01-01 00:00:00',
      '- closed: —',
      '- briefs: T-0013-01',
      '',
      'Implementing.',
      '',
      '### Session questions',
      '',
      '- Which of the two schemas is the real one?',
      '',
    ].join('\n');
  }

  function answer(server, body, id = 'T-0013') {
    return fetch(server.baseUrl + `/api/task/${id}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('runs the worker template in the task worktree, never the briefing one', async () => {
    const root = makeRepoRoot(backlogWithAskingWorker());
    const server = await startServer(root, {
      BRIEFBOARD_SESSION_CMD: nodeCmd("console.log('BRIEFING {id}')"),
      BRIEFBOARD_WORKER_CMD: nodeCmd("console.log('resuming {id} in ' + process.cwd())"),
    });
    // The branch the answer is carrying the work on. It was not in this fixture
    // before T-0393 and the test passed anyway, which was the whole defect: the
    // dispatch created the branch itself, from HEAD, and this test's subject —
    // which template runs and in which directory — cannot tell that apart from a
    // session that resumed something.
    makeBranch(root);

    const res = await answer(server, { text: 'The second one.', restart: true });
    const data = await readJson(res);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(data.status, 'in_progress', answerOf(data));
    assert.strictEqual(data.session, 'started', answerOf(data));
    await waitFor(() => /resuming T-0013 in /.test(readSessionLogs(root)), SPAWN_WAIT_BUDGET_MS, 'the worker output');
    assert.doesNotMatch(readSessionLogs(root), /BRIEFING/);

    const cwd = /resuming T-0013 in (.*)/.exec(readSessionLogs(root))[1].trim();
    assert.strictEqual(fs.realpathSync(cwd), fs.realpathSync(worktreePath(root, 'T-0013')));
    assert.strictEqual(git(['branch', '--show-current'], worktreePath(root, 'T-0013')), 'task/T-0013');
  });

  it('the answer is written even when that session cannot be isolated', async () => {
    const root = makeRoot(backlogWithAskingWorker()); // no git init
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });

    const data = await readJson(await answer(server, { text: 'Saved anyway.', restart: true }));

    assert.strictEqual(data.session, 'not-a-repo', answerOf(data));
    // And not by the branch guard below: a git that cannot be asked at all has
    // said nothing about any branch, so what refuses is the isolation that could
    // not be prepared, with its own reason a moment later (T-0091). Without this
    // the `state.git === 'ok'` half of branchIsGone() could be dropped and every
    // project without git would be told its branch had gone missing.
    assert.notStrictEqual(data.reason, 'no-branch', answerOf(data));
    assert.match(backlogText(root), /### Answers\nSaved anyway\./);
  });

  // ---------- the restart is a dispatch, and takes the dispatch's guard (T-0393) ----------
  //
  // This is the same worker dispatch /resume and /rework make, and it was the one
  // of the three that did not carry their branch check. After the
  // ORCHESTRATOR.md section 7 sweep — which removes the worktree and deletes the
  // branch, in two steps — prepareWorktree() fell through to `worktree add -b
  // <branch> <path> HEAD`, and the answer came back 200 / `started` on a worker
  // that had begun from HEAD with none of the work it believed it was continuing.
  //
  // The rule the fix is written to, and the reason each test below asserts a
  // PAIR: the answer is CONTENT and stands, the restart is an ACTION and is
  // refused. Either half alone is passed by the wrong fix — a guard that refused
  // the whole request would satisfy everything said here about the session and
  // fail everything said about the card, and it would lose a person's writing to
  // protect them from a dispatch.
  it('with the branch gone the answer is saved, the session is refused, and the response says both', async () => {
    const root = makeRepoRoot(backlogWithAskingWorker());
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    // No task/T-0013 at all: an `in_progress` card the sweep has been through,
    // which is exactly the state its two steps leave behind.
    assert.strictEqual(git(['branch', '--list', 'task/T-0013'], root), '');

    const res = await answer(server, { text: 'The second one.', restart: true });
    const data = await readJson(res);

    // Half one, and FIRST because it is the half a wrong fix loses: the person's
    // text is on the card. The obvious guard — refuse the request before the
    // write, the way guardWorkerDispatch() does for the siblings — passes every
    // assertion below about the session and fails these; asserted first, that is
    // what this test then says out loud instead of stopping at a status code.
    const text = backlogText(root);
    assert.match(text, /### Answers\nThe second one\./, 'the answer the person typed is on the card');
    assert.ok(text.includes('Which of the two schemas'), 'and the questions it answers are still there');
    assert.strictEqual(statusOf(root), 'in_progress', 'answering is still not a transition');

    // Half two: the request is a 200 because of that write, and the dispatch is
    // refused inside it, in the class its siblings already refuse with and naming
    // the branch it went looking for.
    assert.strictEqual(res.status, 200, answerOf(data));
    assert.strictEqual(data.answered, true, answerOf(data));
    assert.strictEqual(data.session, 'no-branch', answerOf(data));
    assert.strictEqual(data.reason, 'no-branch', answerOf(data));
    assert.strictEqual(data.branch, 'task/T-0013', answerOf(data));
    assert.match(data.detail, /HEAD/, 'the refusal says what starting anyway would have cost');

    await sleep(300);
    assert.strictEqual(sessionLogs(root).length, 0, 'no session was spawned');
    assert.strictEqual(
      fs.existsSync(worktreePath(root, 'T-0013')),
      false,
      'and no worktree was made from HEAD'
    );
  });

  // The other side of the same line, and what a blanket refusal would fail: the
  // branch is here, so the restart happens — and it happens ON the branch. HEAD
  // is deliberately moved past it, so that "a session started" and "a session
  // started from the right commit" are two different answers this test can tell
  // apart; before the guard the second one was what silently went wrong.
  it('with the branch here the restart happens, and begins on the branch rather than on HEAD', async () => {
    const root = makeRepoRoot(backlogWithAskingWorker());
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    const work = git(['rev-parse', 'HEAD'], root);
    makeBranch(root);
    fs.writeFileSync(path.join(root, 'moved-on.txt'), 'the project went on without this task\n');
    git(['add', '.'], root);
    git(['commit', '-m', 'the project moved on'], root);
    assert.notStrictEqual(git(['rev-parse', 'HEAD'], root), work, 'HEAD is past the branch');

    const data = await readJson(await answer(server, { text: 'The second one.', restart: true }));

    assert.strictEqual(data.answered, true, answerOf(data));
    assert.strictEqual(data.session, 'started', answerOf(data));
    assert.strictEqual(data.reason, undefined, 'a dispatch that happened refuses nothing');
    const tree = worktreePath(root, 'T-0013');
    assert.strictEqual(git(['branch', '--show-current'], tree), 'task/T-0013');
    assert.strictEqual(git(['rev-parse', 'HEAD'], tree), work, 'on the work, not on HEAD');
    assert.match(backlogText(root), /### Answers\nThe second one\./);
  });
});

// The guard is on the ISOLATED dispatch and not on the endpoint (T-0393). A
// review session restarted from an answer runs in the project directory and has
// no branch of its own, so refusing it for a missing `task/T-NNNN` would break
// the half of this endpoint that was never broken (T-0122).
describe('POST /api/task/:id/answer with restart, on a task in review', () => {
  it('the review session is not refused for a branch it never wanted', async () => {
    const root = makeRepoRoot(
      backlogWithReadyTask().replace('- status: ready', '- status: review') +
        ['### Session questions', '', '- Two columns in the brief, three in the diff. Which?', ''].join('\n')
    );
    const server = await startServer(root, {
      // Both configured, so "which kind" is a real choice: the worker one would
      // have wanted a branch.
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_ORCHESTRATOR_CMD: nodeCmd("console.log('review ran in ' + process.cwd())"),
    });
    assert.strictEqual(git(['branch', '--list', 'task/T-0013'], root), '', 'no branch exists at all');

    const data = await readJson(
      await fetch(server.baseUrl + '/api/task/T-0013/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'The three-column one.', restart: true }),
      })
    );

    assert.strictEqual(data.session, 'started', answerOf(data));
    assert.strictEqual(data.reason, undefined, answerOf(data));
    await waitFor(() => /review ran in /.test(readSessionLogs(root)), SPAWN_WAIT_BUDGET_MS, 'the review session');
    assert.strictEqual(
      fs.existsSync(path.join(root, '.briefboard', 'worktrees')),
      false,
      'no worktree is made for a session that has no branch'
    );
  });
});

// ---------- the briefing session is unchanged (T-0076 regression) ----------

describe('the briefing session behind /open keeps its own command and no isolation', () => {
  it('runs in the shared checkout and creates no worktree, even with a worker command set', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_SESSION_CMD: PRINT_CWD,
      BRIEFBOARD_WORKER_CMD: nodeCmd("console.log('WORKER {id}')"),
    });

    const data = await readJson(await open(server));

    assert.strictEqual(data.status, 'open', answerOf(data));
    assert.strictEqual(data.session, 'started', answerOf(data));
    await waitFor(() => hasSessionLine(root), SPAWN_WAIT_BUDGET_MS, 'the session cwd line');

    assert.strictEqual(fs.realpathSync(firstSessionLine(root)), fs.realpathSync(root));
    assert.doesNotMatch(readSessionLogs(root), /WORKER/);
    assert.strictEqual(fs.existsSync(path.join(root, '.briefboard', 'worktrees')), false);
    assert.strictEqual(git(['branch', '--list', 'task/T-0011'], root), '');
  });
});

// ---------- the dispatch a returned card never had (T-0329) ----------
//
// `review -> in_progress` was always a legal transition and never needed
// `--force`; what did not exist was an operation that puts a WORKER on a task
// past `ready`. So what is under test here is the dispatch — the same isolated
// session as /start, on the branch the previous round is already on — and the
// three refusals that are this endpoint's own rather than /start's.
//
// Every status is read back through `tools/task.mjs show`, never from the
// response: the response is the thing under test, and a payload agreeing with
// itself proves nothing about the file the board and the next dispatch read.
// ---------- fixtures the two dispatches past `ready` share ----------
// Written once for the rework suite (T-0329) and used unchanged by the resume one
// (T-0333): both put a worker on a task that already has a branch, so both need
// the same setup counter, the same long-running session and the same way of
// reading the registry. A second copy is how the two suites would start proving
// different things about one endpoint pair.

// Counted by a mark in the project, not by a line in the log: the runner
// echoes the setup command line into that log, so a command announcing itself
// is in there twice for one run and the count would confirm the fixture rather
// than the code (T-0182).
const SETUP_MARK = 'setup-runs.txt';
const SETUP_RUNS = nodeCmd(
  "const fs = require('fs');" +
    "const path = require('path');" +
    `fs.appendFileSync(path.join(process.env.AGENTBOARD_ROOT, '${SETUP_MARK}'), 'ran\\n')`
);

const setupRuns = (root) => {
  const file = path.join(root, SETUP_MARK);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('ran').length - 1 : 0;
};
// Fails only once the test says so, and it keys on a file in the PROJECT rather
// than in its own cwd: the cwd is the worktree, and the worktree of the run
// this has to fail is one that does not exist yet.
const SETUP_FAILS_ON_DEMAND = nodeCmd(
  "const fs = require('fs');" +
    "const path = require('path');" +
    "if (fs.existsSync(path.join(process.env.AGENTBOARD_ROOT, 'fail-setup'))) {" +
    " console.log('SETUP FAILING'); process.exit(1); }" +
    " console.log('SETUP RAN')"
);
const LONG_SESSION = nodeCmd('setInterval(function () {}, 1000)');

async function sessionOf(server, id = 'T-0013') {
  const data = await readJson(await fetch(server.baseUrl + '/api/sessions'));
  return data.sessions.find((s) => s.id === id) || null;
}

/**
 * Waits until the task's session is over, and answers with its record. A round
 * that is still running is a refusal of its own for both dispatches, so a test
 * wanting the NEXT one waits for this rather than racing it.
 */
function sessionEnded(server, id = 'T-0013') {
  return waitFor(
    async () => {
      const record = await sessionOf(server, id);
      return record && record.status !== 'running' ? record : null;
    },
    SPAWN_WAIT_BUDGET_MS,
    `the session of ${id} to end`
  );
}

/** A branch for a task nobody has run here yet, so a dispatch has one to reuse. */
function makeBranch(root, id = 'T-0013') {
  git(['branch', `task/${id}`], root);
}

/** The task's record in the registry the boards of a project share (T-0102). */
function registryRecord(root, id = 'T-0013') {
  return readSessionRegistry(root).sessions.find((r) => r.id === id) || null;
}

describe('POST /api/task/:id/rework', () => {
  /** The same fixture, with the ready task already handed back for review. */
  function backlogWithReviewTask() {
    return backlogWithReadyTask().replace('- status: ready', '- status: review');
  }

  function rework(server, id = 'T-0013') {
    // A worktree is created inside this request exactly as /start's is, so it is
    // bounded by the number measured for that one (T-0223), not by the default.
    return fetch(server.baseUrl + `/api/task/${id}/rework`, {
      method: 'POST',
      timeoutMs: SESSION_START_TIMEOUT_MS,
    });
  }

  /**
   * Round one, as the board itself performs it: the drop into In Progress, a
   * commit the worker leaves on its branch, and the status it writes when it is
   * done. It returns with that session ENDED — a live one is a refusal of its
   * own, which is a test below rather than a race here.
   */
  async function firstRound(server, root, id = 'T-0013') {
    const started = await readJson(await start(server, id));
    assert.strictEqual(started.session, 'started', answerOf(started));
    const ended = await sessionEnded(server, id);
    const tree = worktreePath(root, id);
    fs.writeFileSync(path.join(tree, 'round-one.txt'), 'what the first round did\n');
    git(['add', '.'], tree);
    git(['commit', '-m', 'round one'], tree);
    setStatus(root, id, 'review');
    return { pid: ended.pid, commit: git(['rev-parse', 'HEAD'], tree), tree };
  }

  // The acceptance criterion the endpoint exists for, in one test: two rounds,
  // and the second one is a session that is genuinely new while the branch and
  // the worktree are genuinely the old ones.
  it('dispatches a second round: a new session, on the same branch and worktree', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    const first = await firstRound(server, root);
    cliOk(root, ['note', 'T-0013', '--section', 'Review verdict', '--text', 'REWORK: the second half is missing.']);

    const data = await readJson(await rework(server));

    assert.strictEqual(data.status, 'in_progress', answerOf(data));
    assert.strictEqual(data.session, 'started', answerOf(data));
    assert.strictEqual(statusOf(root), 'in_progress');
    const second = await waitFor(
      async () => {
        const record = await sessionOf(server);
        return record && record.pid !== first.pid ? record : null;
      },
      SPAWN_WAIT_BUDGET_MS,
      'a session that is not the first one'
    );
    assert.strictEqual(second.kind, 'worker', answerOf(second));
    // Its own log, and not an append to the previous round's: a log per session
    // is what keeps the two rounds readable apart (T-0329, requirement 7).
    await waitFor(() => sessionLogs(root).length === 2, SPAWN_WAIT_BUDGET_MS, 'the second session log');
    // The branch and the worktree are the ones the first round left, which is
    // the whole difference between a rework and a start.
    assert.strictEqual(worktreePath(root, 'T-0013'), first.tree);
    assert.strictEqual(git(['branch', '--show-current'], first.tree), 'task/T-0013');
    assert.strictEqual(
      git(['rev-parse', 'HEAD'], first.tree),
      first.commit,
      'the correction begins on the round it is correcting, not on HEAD'
    );
  });

  it('the first round is still readable afterwards: the report, and a verdict that keeps its own section', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    await firstRound(server, root);
    cliOk(root, ['note', 'T-0013', '--section', 'Worker report', '--text', 'Branch: task/T-0013 (round one)']);
    cliOk(root, ['note', 'T-0013', '--section', 'Review verdict', '--text', 'REWORK: round one is not enough.']);

    assert.strictEqual((await readJson(await rework(server))).session, 'started');
    cliOk(root, ['note', 'T-0013', '--section', 'Review verdict', '--text', 'ACCEPT: round two is.']);

    const text = backlogText(root);
    assert.match(text, /Branch: task\/T-0013 \(round one\)/, "the first worker's report is still there");
    assert.match(text, /REWORK: round one is not enough\./, 'and so is the verdict that sent it back');
    assert.match(text, /ACCEPT: round two is\./);
    assert.strictEqual(
      text.split('\n').filter((line) => line.trim() === '### Review verdict').length,
      2,
      'the second verdict opens its own section: merged into the first it would judge the old code as current (T-0122)'
    );
  });

  // T-0348 overturns T-0329's decision 6 ("derived, and stored nowhere"), on
  // purpose and with the reasoning in parser.js: a description records verdicts,
  // not rounds, and no arithmetic over verdict headings can tell an amended
  // verdict from a second round. So the transition is now written down by
  // whoever performs it, and this endpoint is one of the two that perform it.
  //
  // The number this reports CHANGED in exactly one case, and the change is a
  // correction: a card sent back WITHOUT a review session used to report round 1
  // for what was already its second round of work, because the verdict it was
  // counting had never been written. Counting the transition gets it right
  // whether or not anyone wrote a verdict, which is the case below.
  it('the round it is beginning counts the times the card was sent back', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    await firstRound(server, root);

    // A card a human sent back without a review session. It is round TWO: the
    // first round is the one firstRound() just ran, and no verdict being written
    // does not unmake it.
    const bare = await readJson(await rework(server));
    assert.strictEqual(bare.round, 2, answerOf(bare));

    await sessionEnded(server);
    setStatus(root, 'T-0013', 'review');
    cliOk(root, ['note', 'T-0013', '--section', 'Review verdict', '--text', 'REWORK.']);
    const second = await readJson(await rework(server));
    assert.strictEqual(second.round, 3, answerOf(second));

    await sessionEnded(server);
    setStatus(root, 'T-0013', 'review');
    cliOk(root, ['note', 'T-0013', '--section', 'Review verdict', '--text', 'REWORK again.']);
    const third = await readJson(await rework(server));
    assert.strictEqual(third.round, 4, answerOf(third));

    // And it IS in the file now — that is the whole change. The count, not a
    // round number: `reworked: 3` is three times sent back, round four.
    assert.match(backlogText(root), /^- reworked: 3$/m);
  });

  // T-0348, the case the card was filed for. A reviewer who amends a verdict in
  // place — a correction of record, a held-over test result — writes a second
  // `### Review verdict` heading without the card ever going back to a worker.
  // Counting headings called that a second round. The record does not.
  it('a verdict amended in place is not a round: the count comes from the transitions', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    await firstRound(server, root);
    cliOk(root, ['note', 'T-0013', '--section', 'Review verdict', '--text', 'ACCEPT: this is fine.']);
    // The amendment, under a second heading of the same name, with no rework.
    cliOk(root, ['note', 'T-0013', '--section', 'Review verdict', '--text', 'Correction: already merged.']);

    const text = backlogText(root);
    assert.strictEqual(
      text.split('\n').filter((line) => line.trim() === '### Review verdict').length,
      2,
      'the fixture must really carry two verdict headings, or this proves nothing'
    );

    // Sent back once, after both headings were written. Counting headings would
    // make this round 3; it is round 2, because the card was sent back once.
    const data = await readJson(await rework(server));
    assert.strictEqual(data.round, 2, answerOf(data));
    assert.match(backlogText(root), /^- reworked: 1$/m);
  });

  // A dispatch that started no session did not happen, and the round must not
  // stay behind on the card: the status is rolled back, and so is the count
  // (T-0348). Without this the over-count comes back from a new direction.
  //
  // The card here has ALREADY been sent back twice, which is the half the
  // suite's byte-identical assertion cannot reach: that one covers a card with
  // no line at all, this one covers a count that must come back to 2 rather than
  // to nothing.
  it('a dispatch that starts no session gives the round back with the status', async () => {
    const root = makeRepoRoot(
      backlogWithReviewTask().replace('- briefs: T-0013-01', '- briefs: T-0013-01\n- reworked: 2')
    );
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_FAILS_ON_DEMAND,
    });
    makeBranch(root);
    fs.writeFileSync(path.join(root, 'fail-setup'), '1');
    assert.match(backlogText(root), /^- reworked: 2$/m, 'the fixture really carries the count');

    const data = await readJson(await rework(server));

    assert.strictEqual(data.session, 'setup-failed', answerOf(data));
    assert.strictEqual(data.rolledBack, true, answerOf(data));
    assert.strictEqual(statusOf(root), 'review', 'the card is back where it came from');
    assert.match(
      backlogText(root),
      /^- reworked: 2$/m,
      'and it kept the two rounds it did go through, without the one it did not'
    );
  });

  // ---------- a dispatch refused by a session on ANOTHER board (T-0390) ----------
  //
  // Two boards on one project is a state this product supports on purpose
  // (T-0102), and it is the one the refusal before the write cannot see:
  // guardWorkerDispatch() asks sessionRunner.get(), which reads memory, and
  // restore() deliberately skips another live board's records. So this rework
  // gets past the guard, writes `in_progress` and stamps a round, and only then
  // is refused — on the registry FILE, which is where the other board's session
  // is.
  //
  // The other board's session here is the REVIEW one, which is the case that
  // makes the over-count worse than arithmetic: it appends its verdict to the
  // card, and until this was fixed it appended it to a card that had left review.
  it('a rework refused because another board holds the session gives the round back with the status', async () => {
    const root = makeRepoRoot(
      backlogWithReviewTask().replace('- briefs: T-0013-01', '- briefs: T-0013-01\n- reworked: 2')
    );
    makeBranch(root);
    const ours = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    const theirs = await startServer(root, { BRIEFBOARD_REVIEW_CMD: LONG_SESSION });

    const review = await readJson(
      await fetch(theirs.baseUrl + '/api/task/T-0013/review', { method: 'POST' })
    );
    assert.strictEqual(review.session, 'started', answerOf(review));
    // The fixture is the other board's own record, not a description of one: if
    // this is not running, or not theirs, the test below proves nothing.
    const record = registryRecord(root);
    assert.strictEqual(record && record.status, 'running', JSON.stringify(record));
    assert.strictEqual(record.board, theirs.proc.pid, JSON.stringify(record));
    assert.notStrictEqual(record.board, ours.proc.pid, 'the record must belong to the OTHER board');
    assert.strictEqual(
      (await readJson(await fetch(ours.baseUrl + '/api/sessions'))).sessions.filter(
        (session) => session.id === 'T-0013'
      ).length,
      0,
      'and our board must not see it — that is why the guard lets this dispatch through'
    );
    assert.match(backlogText(root), /^- reworked: 2$/m, 'the fixture really carries the count');
    const before = backlogText(root);

    const data = await readJson(await rework(ours));

    assert.strictEqual(data.session, 'already-running', answerOf(data));
    assert.strictEqual(data.rolledBack, true, answerOf(data));
    assert.strictEqual(data.status, 'review', answerOf(data));
    assert.strictEqual(statusOf(root), 'review', 'the card never left review');
    assert.strictEqual(
      backlogText(root),
      before,
      'a round nothing was dispatched for is not a round: the file is as it was'
    );
    assert.match(backlogText(root), /^- reworked: 2$/m, 'the two rounds it did go through are kept');
    // The other board's session is untouched by our refusal, and no worktree of
    // ours was prepared for a dispatch that never happened.
    assert.strictEqual(registryRecord(root).board, theirs.proc.pid, 'their session is still theirs');
    assert.strictEqual(registryRecord(root).status, 'running');
  });

  // The other half of the rule, and the one that fails if the rollback is made
  // unconditional: a refusal from THIS board keeps the card taken. `disabled` is
  // that case on the rework path — no worker command is configured, so the drop
  // is a person taking the task by hand, which is the board's other supported
  // way of working (KEEPS_THE_TASK_TAKEN). The round it counted is the round that
  // person is about to work, so it stays counted too.
  it('a rework this board has no worker command for keeps the card, and the round with it', async () => {
    const root = makeRepoRoot(backlogWithReviewTask());
    const server = await startServer(root, {});
    makeBranch(root);

    const data = await readJson(await rework(server));

    assert.strictEqual(data.session, 'disabled', answerOf(data));
    assert.strictEqual(data.rolledBack, undefined, 'nothing is undone: the task is taken by hand');
    assert.strictEqual(data.status, 'in_progress', answerOf(data));
    assert.strictEqual(statusOf(root), 'in_progress');
    assert.match(backlogText(root), /^- reworked: 1$/m, 'the round the person is about to work');
  });

  // ---------- the branch is the thing that must exist ----------

  it('a missing task/T-NNNN branch is refused, and the card stays in review', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    const first = await firstRound(server, root);
    // Deleted rather than reasoned about: git will not delete a branch that is
    // checked out, so the worktree goes first.
    git(['worktree', 'remove', '--force', first.tree], root);
    git(['branch', '-D', 'task/T-0013'], root);
    const before = backlogText(root);

    const res = await rework(server);
    const data = await readJson(res);

    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'no-branch', answerOf(data));
    assert.match(data.error, /task\/T-0013/, 'the refusal names the branch it looked for');
    assert.strictEqual(statusOf(root), 'review');
    assert.strictEqual(backlogText(root), before, 'a refused rework writes nothing');
  });

  it('a missing worktree over a live branch is NOT refused: it is recreated on that branch', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    const first = await firstRound(server, root);
    // Only the directory, the way the board's own cleanup removes one: the branch
    // and its commits stay, so nothing of the round is lost by recreating it.
    git(['worktree', 'remove', '--force', first.tree], root);
    assert.strictEqual(fs.existsSync(first.tree), false);

    const data = await readJson(await rework(server));

    assert.strictEqual(data.session, 'started', answerOf(data));
    assert.strictEqual(statusOf(root), 'in_progress');
    assert.strictEqual(fs.existsSync(path.join(first.tree, '.git')), true, 'the worktree is back');
    assert.strictEqual(git(['branch', '--show-current'], first.tree), 'task/T-0013');
    assert.strictEqual(
      git(['rev-parse', 'HEAD'], first.tree),
      first.commit,
      'and it is the previous round that came back with it'
    );
  });

  // The other half of the same rule, and the half that costs money: the worktree
  // the first round left is reused, so the project's install is not paid for a
  // second time. The stamp beside the worktree is what records that (T-0150).
  it('an existing worktree is reused, and its preparation is not run again', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_RUNS,
    });
    const first = { tree: worktreePath(root, 'T-0013') };
    await firstRound(server, root);
    // The dispatch answers only once its setup has finished, so this needs no
    // wait of its own — a run that had not happened by now never will.
    assert.strictEqual(setupRuns(root), 1, 'the first round paid for the install');

    const data = await readJson(await rework(server));

    assert.strictEqual(data.session, 'started', answerOf(data));
    assert.strictEqual(fs.existsSync(path.join(first.tree, '.git')), true, 'the same worktree');
    assert.strictEqual(
      setupRuns(root),
      1,
      'the stamp beside the worktree is what makes the second round skip the install'
    );
  });

  // ---------- refusals that leave the card exactly where it was ----------

  it('a task that is not in review is refused, and the backlog is untouched', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    makeBranch(root);
    const before = backlogText(root);

    const res = await rework(server); // T-0013 is `ready`
    const data = await readJson(res);

    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'bad-status', answerOf(data));
    assert.strictEqual(statusOf(root), 'ready');
    assert.strictEqual(backlogText(root), before);
  });

  it('a task the board has never heard of is a 404, not a missing branch', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    const before = backlogText(root);

    const res = await rework(server, 'T-9999');
    const data = await readJson(res);

    assert.strictEqual(res.status, 404, answerOf(data));
    assert.strictEqual(data.reason, undefined, 'an unknown id is not a branch that went missing');
    assert.strictEqual(backlogText(root), before);
  });

  // Refused BEFORE the transition, which is where this endpoint differs from
  // /start on purpose: a `review` card's running session is the review one, and
  // moving the card out from under it buys nothing.
  it('a session already running on the task is refused before anything is written', async () => {
    const root = makeRepoRoot(backlogWithReviewTask());
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_REVIEW_CMD: LONG_SESSION,
    });
    makeBranch(root);
    const review = await readJson(
      await fetch(server.baseUrl + '/api/task/T-0013/review', { method: 'POST' })
    );
    assert.strictEqual(review.session, 'started', answerOf(review));
    const before = backlogText(root);

    const res = await rework(server);
    const data = await readJson(res);

    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'already-running', answerOf(data));
    assert.strictEqual(statusOf(root), 'review');
    assert.strictEqual(backlogText(root), before, 'nothing was written under the running session');
    assert.strictEqual(fs.existsSync(worktreePath(root, 'T-0013')), false, 'and nothing was prepared');
  });

  it('the concurrency cap leaves the card in review, and the file byte-identical', async () => {
    const root = makeRepoRoot(backlogWithReviewTask());
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SESSION_CMD: LONG_SESSION,
      BRIEFBOARD_SESSION_MAX: '1',
    });
    makeBranch(root);
    // The one slot goes to another task's briefing session, so the cap is what
    // this rework meets and not a session of its own.
    const opened = await readJson(
      await fetch(server.baseUrl + '/api/task/T-0011/open', { method: 'POST' })
    );
    assert.strictEqual(opened.session, 'started', answerOf(opened));
    const before = backlogText(root);

    const data = await readJson(await rework(server));

    assert.strictEqual(data.session, 'limit', answerOf(data));
    assert.strictEqual(data.rolledBack, true, answerOf(data));
    assert.strictEqual(data.status, 'review', answerOf(data));
    assert.strictEqual(statusOf(root), 'review');
    assert.strictEqual(backlogText(root), before, 'the transition and its rollback leave the file as it was');
  });

  // ---------- the rollback restores the status this transition came from ----------

  it('a dispatch that fails after the transition puts the card back to review, not to ready', async () => {
    const root = makeRepoRoot(backlogWithReviewTask());
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_FAILS_ON_DEMAND,
    });
    makeBranch(root);
    fs.writeFileSync(path.join(root, 'fail-setup'), '1');

    const data = await readJson(await rework(server));

    assert.strictEqual(data.session, 'setup-failed', answerOf(data));
    assert.strictEqual(data.rolledBack, true, answerOf(data));
    assert.strictEqual(data.status, 'review', answerOf(data));
    assert.strictEqual(statusOf(root), 'review', 'a returned card goes back to review; `ready` would lose the round');
    await waitFor(() => /SETUP FAILING/.test(readSessionLogs(root)), SPAWN_WAIT_BUDGET_MS, 'the setup output');
    const sessions = await readJson(await fetch(server.baseUrl + '/api/sessions'));
    assert.deepStrictEqual(
      sessions.sessions.filter((s) => s.id === 'T-0013'),
      [],
      'nothing was registered, which is what the rollback is for'
    );
  });

  // The other half, and not a formality: a rollback that also fired on the happy
  // path would pass the test above and undo every real dispatch.
  it('a rework that DOES reach a session attempts no rollback', async () => {
    const root = makeRepoRoot(backlogWithReviewTask());
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    makeBranch(root);

    const data = await readJson(await rework(server));

    assert.strictEqual(data.session, 'started', answerOf(data));
    assert.strictEqual(data.rolledBack, undefined, answerOf(data));
    assert.strictEqual(statusOf(root), 'in_progress');
  });

  // ---------- one endpoint, two callers ----------
  //
  // The board's own action and `tools/task.mjs rework` are the same POST, so
  // what is asserted is the STATE each of them leaves — a sentence saying they
  // agree would go on saying it after one of them stopped.
  it('the CLI and the board action leave a card in the same state', async () => {
    const root = makeRepoRoot(
      backlogWithReviewTask() +
        [
          '## T-0014 · Major · Second task in review',
          '- type: feature',
          '- status: review',
          '- created: 2026-01-01 00:00:00',
          '- closed: —',
          '- briefs: T-0014-01',
          '',
        ].join('\n')
    );
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    makeBranch(root, 'T-0013');
    makeBranch(root, 'T-0014');

    const byBoard = await readJson(await rework(server, 'T-0013'));
    const res = cli(root, ['rework', 'T-0014', '--json'], SESSION_START_TIMEOUT_MS);
    const byCli = JSON.parse(res.stdout);

    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.strictEqual(byCli.exit, 0, res.stdout);
    for (const field of ['status', 'session', 'round']) {
      assert.strictEqual(byCli[field], byBoard[field], `${field}: ${res.stdout}`);
    }
    assert.strictEqual(statusOf(root, 'T-0013'), statusOf(root, 'T-0014'));
    assert.strictEqual(statusOf(root, 'T-0014'), 'in_progress');
    for (const id of ['T-0013', 'T-0014']) {
      assert.strictEqual(git(['branch', '--show-current'], worktreePath(root, id)), `task/${id}`);
    }
  });
});

// ---------- putting a worker back on a card whose session died (T-0333) ----------
//
// The third dispatch, and the one that moves nothing: the card is already
// `in_progress` and that is the right status for it, so what is under test is a
// SESSION appearing while the file stays exactly as it was. Its refusals are the
// two /rework makes plus the one that is the whole point — a session that is
// genuinely alive — and each of them has to leave doc/backlog.md byte-identical,
// which here is the same assertion as "the card did not move".
//
// Every status is read back through `tools/task.mjs show`, never from the
// response: the response is the thing under test.
describe('POST /api/task/:id/resume', () => {
  function resume(server, id = 'T-0013') {
    // A worktree may be recreated inside this request exactly as /start's is, so
    // it is bounded by the number measured for that one (T-0223).
    return fetch(server.baseUrl + `/api/task/${id}/resume`, {
      method: 'POST',
      timeoutMs: SESSION_START_TIMEOUT_MS,
    });
  }

  /**
   * The card this endpoint exists for, made the way it really happens: a worker
   * is dispatched into `in_progress`, commits something, and its session ends
   * without ever writing `review`. What is left is a card whose status says an
   * agent is on it and a registry that says none is.
   */
  async function deadSession(server, root, id = 'T-0013') {
    const started = await readJson(await start(server, id));
    assert.strictEqual(started.session, 'started', answerOf(started));
    const ended = await sessionEnded(server, id);
    const tree = worktreePath(root, id);
    fs.writeFileSync(path.join(tree, 'half-done.txt'), 'what the session got through\n');
    git(['add', '.'], tree);
    git(['commit', '-m', 'half done'], tree);
    assert.strictEqual(statusOf(root, id), 'in_progress', 'the dead session left the card taken');
    return { pid: ended.pid, commit: git(['rev-parse', 'HEAD'], tree), tree };
  }

  // The acceptance criterion the endpoint exists for, in one test: a session that
  // is genuinely new, on the branch and the worktree the dead one left, and a
  // backlog nobody wrote to — the file is compared byte for byte, because
  // "moves nothing" is the point and a status read alone would pass over a
  // rewrite that changed something else.
  it('starts a new session and moves nothing: the card is in_progress before and after', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    const dead = await deadSession(server, root);
    const before = backlogText(root);

    const data = await readJson(await resume(server));

    assert.strictEqual(data.session, 'started', answerOf(data));
    assert.strictEqual(data.status, 'in_progress', answerOf(data));
    assert.strictEqual(statusOf(root), 'in_progress');
    assert.strictEqual(backlogText(root), before, 'a resume writes nothing at all');
    // Asserted against the REGISTRY and not against the answer above: the answer
    // is what is under test, and `started` says a session began, not which one.
    const second = await waitFor(
      async () => {
        const record = await sessionOf(server);
        return record && record.pid !== dead.pid ? record : null;
      },
      SPAWN_WAIT_BUDGET_MS,
      'a session that is not the one that died'
    );
    assert.strictEqual(second.kind, 'worker', answerOf(second));
    // Its own log, and not an append to the previous session's: a log per session
    // is what keeps the two readable apart. Its STATUS is deliberately not
    // asserted - this fixture's session prints one line and exits, so it may be
    // over before the registry is read, and a session that ran is what was asked
    // for.
    await waitFor(() => sessionLogs(root).length === 2, SPAWN_WAIT_BUDGET_MS, 'the second session log');
    // The work being resumed is what it resumes on.
    assert.strictEqual(git(['branch', '--show-current'], dead.tree), 'task/T-0013');
    assert.strictEqual(
      git(['rev-parse', 'HEAD'], dead.tree),
      dead.commit,
      'the new session begins on what the dead one committed, not on HEAD'
    );
  });

  // The distinction the whole card is about, and the two tests that make it are
  // this one and the one above: the STATUS is `in_progress` in both, and the
  // answers are opposite. So what decides is the registry, which is the only
  // thing that can tell a dead session from a live one.
  it('a session that is genuinely running is refused, and the backlog is untouched', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: LONG_SESSION });
    const started = await readJson(await start(server));
    assert.strictEqual(started.session, 'started', answerOf(started));
    // Not a fixture that merely says `running`: the record is the board's own,
    // for a process it spawned and has not reaped.
    const live = await sessionOf(server);
    assert.strictEqual(live.status, 'running', answerOf(live));
    assert.strictEqual(statusOf(root), 'in_progress');
    const before = backlogText(root);

    const res = await resume(server);
    const data = await readJson(res);

    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'already-running', answerOf(data));
    assert.strictEqual(statusOf(root), 'in_progress');
    assert.strictEqual(backlogText(root), before);
    assert.strictEqual((await sessionOf(server)).pid, live.pid, 'and the live session is still the one');
  });

  // The same fact from the other side of the registry, and the one /rework had to
  // change for (T-0390): the session belongs to ANOTHER board, so this board's
  // guard cannot see it and the refusal comes from the dispatch instead of from
  // the guard. /resume is unaffected by that distinction and must stay so — it
  // writes no status, so there is nothing for a rollback to undo, and the answer
  // is the whole of what this call changes.
  it("a live session on ANOTHER board refuses a resume too, and still writes nothing", async () => {
    const root = makeRepoRoot();
    const theirs = await startServer(root, { BRIEFBOARD_WORKER_CMD: LONG_SESSION });
    const ours = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    // Their board's own dispatch, so the card is `in_progress` because a worker
    // really is on it — and the record is a session they spawned, not a line
    // written into the file by this test.
    const started = await readJson(await start(theirs));
    assert.strictEqual(started.session, 'started', answerOf(started));
    const record = registryRecord(root);
    assert.strictEqual(record && record.status, 'running', JSON.stringify(record));
    assert.strictEqual(record.board, theirs.proc.pid, 'the session belongs to the other board');
    assert.strictEqual(await sessionOf(ours), null, 'and this board cannot see it');
    const before = backlogText(root);

    const res = await resume(ours);
    const data = await readJson(res);

    assert.strictEqual(res.status, 200, answerOf(data));
    assert.strictEqual(data.session, 'already-running', answerOf(data));
    assert.strictEqual(data.rolledBack, undefined, 'a resume writes nothing, so it undoes nothing');
    assert.strictEqual(data.status, 'in_progress', answerOf(data));
    assert.strictEqual(backlogText(root), before, 'and the card is exactly where it was');
    assert.strictEqual(registryRecord(root).pid, record.pid, 'their session is untouched by ours');
  });

  it('a card in ready, in review or closed is refused with the wrong-status code', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    makeBranch(root); // so the refusal cannot be the branch check answering instead

    // Each entry is what it takes to GET there from the previous one, so the
    // card walks its own lifecycle rather than being written into a state.
    const stepsTo = { ready: [], review: ['in_progress', 'review'], done: ['done'] };
    for (const status of ['ready', 'review', 'done']) {
      for (const step of stepsTo[status]) setStatus(root, 'T-0013', step);
      const before = backlogText(root);

      const res = await resume(server);
      const data = await readJson(res);

      assert.strictEqual(res.status, 409, `${status}: ${answerOf(data)}`);
      assert.strictEqual(data.reason, 'bad-status', `${status}: ${answerOf(data)}`);
      assert.strictEqual(statusOf(root), status);
      assert.strictEqual(backlogText(root), before, `${status}: a refused resume writes nothing`);
      assert.strictEqual(fs.existsSync(worktreePath(root, 'T-0013')), false, 'and prepares nothing');
    }
  });

  it('a task the board has never heard of is a 404, not a missing branch', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    const before = backlogText(root);

    const res = await resume(server, 'T-9999');
    const data = await readJson(res);

    assert.strictEqual(res.status, 404, answerOf(data));
    assert.strictEqual(data.reason, undefined, 'an unknown id is not a branch that went missing');
    assert.strictEqual(backlogText(root), before);
  });

  // ---------- the branch is the thing that must exist (T-0329's rule, unchanged) ----------

  it('a missing task/T-NNNN branch is refused: resuming would start from HEAD without the work', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    const dead = await deadSession(server, root);
    // git will not delete a branch that is checked out, so the worktree goes first.
    git(['worktree', 'remove', '--force', dead.tree], root);
    git(['branch', '-D', 'task/T-0013'], root);
    const before = backlogText(root);

    const res = await resume(server);
    const data = await readJson(res);

    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'no-branch', answerOf(data));
    assert.match(data.error, /task\/T-0013/, 'the refusal names the branch it looked for');
    assert.strictEqual(statusOf(root), 'in_progress');
    assert.strictEqual(backlogText(root), before);
    assert.strictEqual(fs.existsSync(dead.tree), false, 'and no worktree was made from HEAD');
  });

  // The opposite case, and the one the orchestrator's brief for T-0329 got wrong
  // before its worker corrected it: the worktree comes back AND its setup runs
  // again, because setUpWorktree() clears the stamp for a worktree it created —
  // the old stamp must not vouch for a tree whose node_modules went with it
  // (T-0150).
  it('a missing worktree over a live branch is recreated, and its preparation runs again', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_RUNS,
    });
    const dead = await deadSession(server, root);
    assert.strictEqual(setupRuns(root), 1, 'the session that died paid for the install');
    git(['worktree', 'remove', '--force', dead.tree], root);
    assert.strictEqual(fs.existsSync(dead.tree), false);

    const data = await readJson(await resume(server));

    assert.strictEqual(data.session, 'started', answerOf(data));
    assert.strictEqual(fs.existsSync(path.join(dead.tree, '.git')), true, 'the worktree is back');
    assert.strictEqual(git(['branch', '--show-current'], dead.tree), 'task/T-0013');
    assert.strictEqual(
      git(['rev-parse', 'HEAD'], dead.tree),
      dead.commit,
      'and the work came back with it'
    );
    assert.strictEqual(setupRuns(root), 2, 'a recreated worktree is not vouched for by the old stamp');
  });

  it('a worktree that is still there is reused, and its preparation is not run again', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SETUP_CMD: SETUP_RUNS,
    });
    const dead = await deadSession(server, root);
    assert.strictEqual(setupRuns(root), 1);

    const data = await readJson(await resume(server));

    assert.strictEqual(data.session, 'started', answerOf(data));
    assert.strictEqual(fs.existsSync(path.join(dead.tree, '.git')), true, 'the same worktree');
    assert.strictEqual(setupRuns(root), 1, 'the stamp beside it is what makes the resume skip the install');
  });

  // ---------- there is no rollback here, and that is the design ----------
  //
  // Its two siblings each undo their transition when the dispatch registers no
  // session (T-0325, T-0329). This one wrote no status, so there is nothing to
  // undo and no status to undo it TO: the card was `in_progress` with no session
  // before the call and is `in_progress` with no session after it. The test that
  // would catch a rollback being added "for symmetry" is this one.
  it('a dispatch that starts no session rolls nothing back, because nothing was written', async () => {
    const root = makeRepoRoot();
    const server = await startServer(root, {
      BRIEFBOARD_WORKER_CMD: PRINT_CWD,
      BRIEFBOARD_SESSION_CMD: LONG_SESSION,
      BRIEFBOARD_SESSION_MAX: '1',
    });
    await deadSession(server, root);
    // The one slot goes to another task's briefing session, so what this resume
    // meets is the cap and not a session of its own.
    const opened = await readJson(await open(server, 'T-0011'));
    assert.strictEqual(opened.session, 'started', answerOf(opened));
    const before = backlogText(root);

    const data = await readJson(await resume(server));

    assert.strictEqual(data.session, 'limit', answerOf(data));
    assert.strictEqual(data.rolledBack, undefined, 'nothing was written, so nothing is rolled back');
    assert.strictEqual(data.status, 'in_progress', answerOf(data));
    assert.strictEqual(statusOf(root), 'in_progress', 'the card stays where the dead session left it');
    assert.strictEqual(backlogText(root), before);
  });

  // ---------- one endpoint, two callers ----------
  //
  // What is asserted is the STATE each of them leaves, not that they agree: a
  // sentence saying they agree would go on saying it after one of them stopped.
  it('the CLI and the board action leave a card in the same state', async () => {
    const root = makeRepoRoot(
      backlogWithReadyTask().replace('- status: ready', '- status: in_progress') +
        [
          '## T-0014 · Major · Second task under work',
          '- type: feature',
          '- status: in_progress',
          '- created: 2026-01-01 00:00:00',
          '- closed: —',
          '- briefs: T-0014-01',
          '',
        ].join('\n')
    );
    const server = await startServer(root, { BRIEFBOARD_WORKER_CMD: PRINT_CWD });
    makeBranch(root, 'T-0013');
    makeBranch(root, 'T-0014');
    const before = backlogText(root);

    const byBoard = await readJson(await resume(server, 'T-0013'));
    const res = cli(root, ['resume', 'T-0014', '--json'], SESSION_START_TIMEOUT_MS);
    const byCli = JSON.parse(res.stdout);

    assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);
    assert.strictEqual(byCli.exit, 0, res.stdout);
    for (const field of ['status', 'session']) {
      assert.strictEqual(byCli[field], byBoard[field], `${field}: ${res.stdout}`);
    }
    assert.strictEqual(statusOf(root, 'T-0013'), statusOf(root, 'T-0014'));
    assert.strictEqual(statusOf(root, 'T-0014'), 'in_progress');
    assert.strictEqual(backlogText(root), before, 'neither caller wrote to the backlog');
    for (const id of ['T-0013', 'T-0014']) {
      assert.strictEqual(git(['branch', '--show-current'], worktreePath(root, id)), `task/${id}`);
    }
  });
});
