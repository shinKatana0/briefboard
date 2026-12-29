'use strict';

// `briefboard serve --detach`, `briefboard status` and `briefboard stop` (T-0326).
//
// What makes this file worth reading rather than skimming: the risk here is not
// process handling, it is that a board nobody watches can hold agent processes
// for days. Measured on Windows 11, a board killed with `taskkill /f` left the
// session's launcher dead and the WORKER alive, still appending five seconds
// later (server/sessions.js) — so "no agent is left running" holds on the ORDERLY
// path only. Every test below therefore asserts what the commands do NOT do as
// hard as what they do: `stop` never kills, and a board it could not reach is
// still alive afterwards.
//
// Every board here is started through the CLI and reached over HTTP: a pid is
// not an answer (T-0325), so "up" is only ever asserted by a request.
//
// Run with: npm test  (or: node --test tests/board-detach.test.js)

const { REDIRECTED_ENV_VARS } = require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { fetch, stopProcess } = require('./helpers/bounded.js');
const { occupyPort, freePort } = require('./helpers/board.js');
const { AUTO_PORT_VALUE } = require('../server/listen.js');
const { waitFor, SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');
const timing = require('./helpers/timing.js');
const { removeTree } = require('./helpers/rm.js');
const { tempDir } = require('./helpers/tmp.js');
// The board's own liveness check, not a hand-written kill(pid, 0): on POSIX that
// succeeds for a killed-but-unreaped process (T-0202, T-0209).
const { isProcessAlive, isZombieState, probeProcessTable, readSessionRegistry, TABLE_SYNC_TIMEOUT_MS } = require('../server/sessions.js');
const { tracePathFor, boardsDir, logsDir, legacyDirFor } = require('../server/trace.js');
const { BOARD_EXITS } = require('../server/boardstatus.js');

const BIN_PATH = path.join(__dirname, '..', 'bin', 'briefboard-init.mjs');
const TASK_CLI = path.join(__dirname, '..', 'tools', 'task.mjs');
const REPO_ROOT = path.join(__dirname, '..');

const cleanups = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
  // One registry for the whole file since T-0375, so an entry a test wrote by
  // hand — or one a board left behind — is otherwise read by the next test as
  // one of its own. Emptied after the boards above have been stopped.
  fs.rmSync(boardsDir(), { recursive: true, force: true });
});

function makeProject() {
  // realpath: on macOS os.tmpdir() is a symlink and the CLI prints the resolved
  // path, which two commands then have to agree on.
  const root = fs.realpathSync(tempDir('briefboard-detach-test-'));
  cleanups.push(() => removeTree(root));
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), '# Backlog\n');
  return root;
}

// Where the commands that must not depend on the project are run from. Not the
// project, not a parent of it, and made by the same helper so it is removed with
// everything else.
function elsewhere() {
  const dir = fs.realpathSync(tempDir('briefboard-elsewhere-'));
  cleanups.push(() => removeTree(dir));
  return dir;
}

// The CLI, run to completion in the project directory. PORT is never inherited:
// a board must take a kernel-given port rather than compete for the human range
// 4571-4590 that the suite exhausted in T-0139.
function runCli(root, args, env = {}, timeout) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: root,
    env: {
      ...process.env,
      // PORT=auto: the kernel hands out a free port atomically, so no test here
      // competes for the 4571-4590 range a human runs boards in (T-0123, T-0139).
      PORT: AUTO_PORT_VALUE,
      BRIEFBOARD_NAME: '',
      BRIEFBOARD_WATCHDOG_MS: 'off',
      ...env,
    },
    encoding: 'utf8',
    ...(timeout === undefined ? {} : { timeout }),
  });
}

function runTaskCli(root, args) {
  return spawnSync(process.execPath, [TASK_CLI, ...args], {
    cwd: root,
    env: { ...process.env, AGENTBOARD_ROOT: root },
    encoding: 'utf8',
  });
}

// The pid and the URL of a board this project started detached — read back from
// what the command printed, because that IS the interface under test.
const DETACHED_RE = /board pid (\d+) is up at (http:\/\/\S+)/;
const TIMEOUT_LINE = /^briefboard: the board process \(pid ([1-9]\d*)\) did not answer within [1-9]\d* ms$/;

function logPathOf(res) {
  const m = /^log: (.+)$/m.exec(res.stdout);
  assert.ok(m, `the command must print where it writes: ${res.stdout}\n${res.stderr}`);
  return m[1].trim();
}

function readFixturePrefix(file, directory) {
  const dir = fs.lstatSync(directory, { throwIfNoEntry: false });
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!dir || !stat) return null;
  assert.ok(dir.isDirectory() && !dir.isSymbolicLink() && stat.isFile() && !stat.isSymbolicLink());
  assert.equal(path.dirname(fs.realpathSync(file)), fs.realpathSync(directory));
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(8192);
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    return bytes.toString('utf8', 0, size);
  } finally {
    fs.closeSync(fd);
  }
}

async function settleDetachedTimeout(res, launch, lines) {
  const { project, home, before, after } = launch;
  assert.equal(home, path.resolve(REDIRECTED_ENV_VARS.BRIEFBOARD_HOME), 'private fixture registry');
  const temp = fs.realpathSync(os.tmpdir());
  const homeStat = fs.lstatSync(home);
  assert.ok(homeStat.isDirectory() && !homeStat.isSymbolicLink(), 'private fixture home directory');
  assert.equal(path.dirname(fs.realpathSync(home)), temp, 'private fixture home parent');
  assert.equal(path.dirname(project), temp, 'private fixture project parent');
  assert.match(path.basename(project), new RegExp(`^briefboard-detach-test-pid${process.pid}-[A-Za-z0-9]{6}$`));
  assert.equal(fs.realpathSync(project), project);
  assert.equal(lines.length, 1, 'unambiguous timeout outcome');
  const match = TIMEOUT_LINE.exec(lines[0]);
  assert.ok(match, 'exact detached timeout');
  const pid = Number(match[1]);
  assert.ok(Number.isSafeInteger(pid) && Number.isSafeInteger(res.pid) && res.pid > 0 && pid !== res.pid);
  assert.ok(!res.signal && !res.error, 'the launcher returned its own timeout');

  const stdout = res.stdout.split(/\r?\n/);
  assert.ok(stdout.includes(`briefboard serve --detach - project ${project}`), 'launcher project');
  assert.equal(stdout.filter(line => line.startsWith('log: ')).length, 1, 'unambiguous launch log');
  const log = logPathOf(res);
  const logDir = path.join(home, 'logs');
  assert.equal(path.dirname(log), logDir, 'private fixture log directory');
  assert.match(path.basename(log), new RegExp(`^serve-\\d{8}T\\d{6}-${res.pid}(?:-\\d+)?\\.log$`), 'launcher PID in its own log name');
  const header = readFixturePrefix(log, logDir)?.split(/\r?\n/, 1)[0];
  const logged = /^=== briefboard serve --detach (\S+) - project (.*) ===$/.exec(header || '');
  assert.ok(logged && logged[2] === project, 'launch log project');
  const issued = Date.parse(logged[1]);
  assert.ok(issued >= before && issued <= after, 'log creation within the observed launch');
  if (!isProcessAlive(pid)) return 'native-exit';

  const entryDir = path.join(home, 'boards');
  const file = path.join(entryDir, `${pid}.json`);
  const { trace, entry } = await waitFor(() => {
    const entry = readFixturePrefix(file, entryDir);
    if (!entry) return false;
    const trace = JSON.parse(entry);
    assert.equal(trace.pid, pid, 'trace PID');
    assert.equal(trace.project, project, 'trace project');
    assert.equal(trace.host, '127.0.0.1', 'fixture board loopback address');
    assert.ok(Number.isInteger(trace.port) && trace.port > 0 && trace.port <= 65535);
    assert.ok(typeof trace.since === 'string' && trace.since, 'trace process creation identity');
    const written = Date.parse(trace.startedAt);
    assert.ok(written >= issued, 'trace written after launch log');
    const child = (readFixturePrefix(log, logDir) || '').split(/\r?\n/);
    if (!child.includes(`trace:      ${file}`) || written >= Date.now()) return false;
    assert.ok(child.includes(`briefboard serve - project ${project}`), 'child log confirms the project');
    return { trace, entry };
  }, SPAWN_WAIT_BUDGET_MS, 'the detached timeout fixture trace and own startup log');

  // One fresh table after the trace has appeared. A reused PID, missing process
  // creation time, or refused table gives this fixture no authority to stop it.
  const observed = await probeProcessTable(process.platform, TABLE_SYNC_TIMEOUT_MS);
  assert.ok(observed.rows, `could not verify current process identity (${observed.code})`);
  const row = observed.rows.find(candidate => candidate.pid === pid);
  if ((!row || isZombieState(row.state)) && !isProcessAlive(pid)) return 'native-exit';
  assert.ok(row && row.since === trace.since, 'current process creation identity');
  if (process.platform === 'linux') {
    // The process table token identifies the generation. Its coarse wall time
    // can precede this launch's clock window, so bind the PID to the actual log.
    const expected = fs.lstatSync(log, { bigint: true });
    assert.ok(expected.isFile(), 'regular private fixture log');
    for (const fd of [1, 2]) {
      const actual = fs.statSync(`/proc/${pid}/fd/${fd}`, { bigint: true });
      assert.ok(actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino,
        `detached process descriptor ${fd} holds the private launch log`);
    }
  } else {
    const created = Date.parse(/^\d{4}-\d{2}-\d{2} /.test(row.since) ? row.since.replace(' ', 'T') : row.since);
    assert.ok(created >= Math.floor(before / 1000) * 1000 && created <= after, 'process creation within the observed launch');
    if (process.platform === 'win32') assert.equal(row.ppid, res.pid, 'detached process belongs to the launcher PID');
  }
  assert.equal(readFixturePrefix(file, entryDir), entry, 'unchanged trace before stop');

  const stopped = runCli(project, ['stop', '--pid', String(pid)], { BRIEFBOARD_HOME: home }, SPAWN_WAIT_BUDGET_MS);
  assert.equal(stopped.status, 0, stopped.error?.message || stopped.stderr);
  assert.match(stopped.stdout, new RegExp(`^board pid ${pid} stopped;`, 'm'));
  assert.ok(!isProcessAlive(pid), 'detached timeout board settled');
  assert.ok(!fs.existsSync(file), 'settled board removed its own trace');
  return 'orderly-stop';
}

function registerDetachedTimeout(res, launch) {
  if (res.status !== BOARD_EXITS['detach-failed']) return;
  const lines = res.stderr.split(/\r?\n/).filter(line => line.startsWith('briefboard: the board process '));
  if (!lines.length) return;
  cleanups.push(async () => {
    const boardPid = Number(TIMEOUT_LINE.exec(lines[0])?.[1]) || null;
    try {
      const outcome = await settleDetachedTimeout(res, launch, lines);
      timing.record('detached-timeout-settlement', { launcherPid: res.pid, boardPid, outcome });
      return outcome;
    } catch (cause) {
      timing.record('detached-timeout-settlement', { launcherPid: res.pid, boardPid, outcome: 'unresolved' });
      throw new Error(`Detached fixture settlement unresolved\n${res.stdout}\n${res.stderr}`, { cause });
    }
  });
}

function detach(root, args = [], env = {}) {
  const project = path.resolve(root, String(env.AGENTBOARD_ROOT ?? process.env.AGENTBOARD_ROOT ?? '').trim() || '.');
  const home = path.resolve(String(env.BRIEFBOARD_HOME ?? process.env.BRIEFBOARD_HOME ?? '').trim());
  const before = Date.now();
  const res = runCli(root, ['serve', '--detach', ...args], env);
  const launch = { project, home, before, after: Date.now() };
  const m = DETACHED_RE.exec(res.stdout);
  if (m) {
    const pid = Number(m[1]);
    // Never left running for the next test, whatever this one asserts. Asking is
    // enough: the board is ours and it answers.
    //
    // Asked from the repository and not from the project (T-0375): a test here
    // may have REMOVED the project, and a cleanup whose cwd is gone does not run
    // at all — which is how seven detached boards came to run for more than a
    // day. --all-projects is what lets it reach the board from anywhere.
    cleanups.push(async () => {
      if (!isProcessAlive(pid)) return;
      const stop = runCli(REPO_ROOT, ['stop', '--pid', String(pid), '--all-projects']);
      if (!isProcessAlive(pid)) return;
      // The last resort, and the only place in this file where a board is
      // killed. `stop` refusing to kill is the product's decision and it is
      // right; a TEST that accepts the refusal and walks away is a test that
      // leaves a board running on the machine, which is the very incident this
      // card is about — measured while writing it: a deliberately broken build
      // stranded three boards in one run, and they had to be found with
      // Get-NetTCPConnection and shut down by hand.
      let signalError;
      try {
        process.kill(pid);
      } catch (error) {
        // After a successful stop, the PID can be reaped between the liveness
        // check's signal-0 and its process-table read. ESRCH means the fallback
        // sent no signal. Require fresh absence before accepting that outcome.
        if (error.code === 'ESRCH' && stop.status === 0 && stop.signal === null && !stop.error && !isProcessAlive(pid)) return;
        signalError = error;
      }
      const diagnostic = [
        `briefboard stop (exit ${stop.status}, signal ${stop.signal})`,
        stop.error?.message,
        stop.stdout,
        stop.stderr,
        signalError ? `teardown signal failed (${signalError.code || signalError.message})` : 'teardown sent a fallback signal',
      ].filter(Boolean).join('\n');
      await waitFor(() => !isProcessAlive(pid), SPAWN_WAIT_BUDGET_MS, `board pid ${pid} to be gone\n${diagnostic}`);
      throw new Error(`board pid ${pid} did not settle through "briefboard stop"\n${diagnostic}`);
    });
    return { res, pid, url: m[2], launch };
  }
  registerDetachedTimeout(res, launch);
  return { res, pid: null, url: null };
}

describe('a detached fixture after a startup timeout (T-0553)', () => {
  it('keeps the timeout, refuses foreign launch evidence, and settles its original board', async () => {
    const root = makeProject();
    const { res, pid, launch } = detach(root);
    assert.ok(pid, `${res.stdout}\n${res.stderr}`);
    const failure = {
      ...res,
      status: BOARD_EXITS['detach-failed'],
      stdout: res.stdout.split(/\r?\n/).filter(line => /^briefboard serve --detach |^log: /.test(line)).join('\n'),
      stderr: `briefboard: the board process (pid ${pid}) did not answer within 30000 ms\n`,
    };
    const queue = (result) => {
      const count = cleanups.length;
      registerDetachedTimeout(result, launch);
      assert.equal(cleanups.length, count + 1);
      return cleanups.pop();
    };
    const remainsUnresolved = (reason) => (error) => {
      assert.match(error.message, /Detached fixture settlement unresolved/);
      assert.ok(error.message.includes(failure.stderr));
      assert.match(error.cause.message, reason);
      return true;
    };

    const wrongLog = { ...failure, stdout: failure.stdout.replace(/^log: .+$/m, `log: ${path.join(root, 'serve.log')}`) };
    await assert.rejects(queue(wrongLog), remainsUnresolved(/private fixture log directory/));
    assert.ok(isProcessAlive(pid), 'the unrelated log cannot authorize stopping the board');

    const entry = tracePathFor(pid);
    const saved = fs.readFileSync(entry);
    const trace = JSON.parse(saved);
    try {
      fs.writeFileSync(entry, JSON.stringify({ ...trace, since: 'different process creation' }));
      await assert.rejects(queue(failure), remainsUnresolved(/current process creation identity/));
      assert.ok(isProcessAlive(pid), 'a mismatched process identity cannot authorize stopping the board');
    } finally {
      if (fs.existsSync(entry)) fs.writeFileSync(entry, saved);
    }

    if (process.platform === 'linux') {
      const log = logPathOf(res);
      const heldLog = `${log}.held`;
      assert.ok(!fs.existsSync(heldLog));
      fs.renameSync(log, heldLog);
      try {
        fs.copyFileSync(heldLog, log, fs.constants.COPYFILE_EXCL);
        assert.deepEqual(fs.readFileSync(log), fs.readFileSync(heldLog));
        await assert.rejects(queue(failure), remainsUnresolved(/descriptor 1 holds the private launch log/));
        assert.ok(isProcessAlive(pid), 'an identical log copy cannot authorize stopping the board');
      } finally {
        fs.renameSync(heldLog, log);
      }
    }

    assert.equal(await queue(failure)(), 'orderly-stop');
    assert.equal(failure.status, BOARD_EXITS['detach-failed'], 'cleanup does not change the original timeout');
    assert.ok(!isProcessAlive(pid));
    assert.deepEqual(traceFiles(), [], 'there is no detached trace for the next fixture');
    const next = runCli(makeProject(), ['status']);
    assert.equal(next.status, 0, next.stderr);
    assert.match(next.stdout, /no board is running for this project/);
  });
});

// A pid that is certainly alive and certainly not a board: what `stop` must
// refuse to touch.
function liveStranger() {
  const child = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], {
    stdio: 'ignore',
  });
  cleanups.push(() => stopProcess(child));
  return child.pid;
}

// A pid that certainly belonged to a process and certainly does not now.
function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

function writeTrace(root, pid, extra = {}) {
  const file = tracePathFor(pid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      trace: 1,
      pid,
      port: 1,
      host: '127.0.0.1',
      project: root,
      version: '0.0.0',
      startedAt: new Date().toISOString(),
      ...extra,
    })
  );
  return file;
}

// The registry as every reader sees it: reconcileSession() marks a record whose
// board is gone as interrupted, and a raw read of the file would miss that.
const readRegistry = (root) => readSessionRegistry(root).sessions;

// Every entry in the registry, wherever its project is: these assertions are
// about what claims to be running at all, and since T-0375 that is one directory
// for the machine rather than one per project.
const traceFiles = () => {
  try {
    return fs.readdirSync(boardsDir()).filter((n) => /^\d+\.json$/.test(n)).sort();
  } catch {
    return [];
  }
};

describe('briefboard serve --detach (T-0326)', () => {
  it('reports the board only once it has answered on its port, and it outlives the terminal', async () => {
    const root = makeProject();

    const { res, pid, url } = detach(root);

    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.ok(pid, `the command must name the pid and the URL: ${res.stdout}\n${res.stderr}`);
    // The parent has exited — spawnSync returned — so this request is made to a
    // board whose terminal is gone. That is the whole feature, and a pid would
    // not prove it (T-0325).
    const answer = await fetch(url + '/');
    await answer.arrayBuffer();
    assert.strictEqual(answer.status, 200, 'the detached board answers after its parent is gone');
    assert.ok(isProcessAlive(pid), 'and the process it named is the one still there');
    // The URL is the port the board really bound, not the one that was asked for:
    // the trace is where it says so.
    const trace = JSON.parse(fs.readFileSync(tracePathFor(pid), 'utf8'));
    assert.ok(url.endsWith(`:${trace.port}`), `${url} must carry the bound port ${trace.port}`);
  });

  it('a board that cannot bind is reported as such, exits non-zero, and leaves nothing running', async () => {
    const root = makeProject();
    const taken = await occupyPort();
    cleanups.push(() => taken.close());

    const res = runCli(root, ['serve', '--detach', '--port', String(taken.port)]);

    assert.strictEqual(res.status, BOARD_EXITS['detach-failed'], `${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, DETACHED_RE, 'no board may be announced');
    assert.match(res.stderr, /the board did not start/);
    // The reason is in front of whoever ran it, not only in a file: a detached
    // board has no terminal, so its own words have to be carried back.
    assert.match(res.stderr, new RegExp(`port ${taken.port} is already in use`));
    assert.deepStrictEqual(traceFiles(), [], 'nothing claims to be running');
  });
});

describe('briefboard status (T-0326)', () => {
  it('and `task.mjs board` report the same boards, because they are one function', async () => {
    const root = makeProject();
    const { res: started, pid } = detach(root);
    assert.ok(pid, `${started.stdout}\n${started.stderr}`);

    const status = runCli(root, ['status']);
    const board = runTaskCli(root, ['board']);

    assert.strictEqual(status.status, 0, status.stderr);
    assert.strictEqual(board.status, 0, board.stderr);
    assert.match(status.stdout, new RegExp(`pid ${pid}\\b`), `the board must be in it: ${status.stdout}`);
    // Compared, not asserted in a sentence: two commands rendering one registry
    // from two code paths is drift with a schedule.
    assert.strictEqual(status.stdout, board.stdout);
  });

  it('never reports a stale entry as a running board, and clears it out', () => {
    const root = makeProject();
    const gone = deadPid();
    const file = writeTrace(root, gone);
    assert.ok(fs.existsSync(file), 'the file is there before either command runs');

    const status = runCli(root, ['status']);

    assert.strictEqual(status.status, 0, status.stderr);
    assert.doesNotMatch(status.stdout, new RegExp(`pid ${gone}\\b`));
    assert.match(status.stdout, /no board is running for this project/);
    assert.ok(!fs.existsSync(file), 'and the entry it judged dead is removed');

    // The other entry point, against its own stale entry, so the claim covers
    // both and not just the one that happened to run first.
    const again = writeTrace(root, gone);
    const board = runTaskCli(root, ['board']);
    assert.strictEqual(board.status, 0, board.stderr);
    assert.doesNotMatch(board.stdout, new RegExp(`pid ${gone}\\b`));
    assert.ok(!fs.existsSync(again), 'task.mjs board clears it too');
  });
});

describe('briefboard stop (T-0326)', () => {
  it('stops the board through the shutdown endpoint and the process is gone afterwards', async () => {
    const root = makeProject();
    const { res: started, pid, url } = detach(root);
    assert.ok(pid, `${started.stdout}\n${started.stderr}`);

    const res = runCli(root, ['stop']);

    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, new RegExp(`board pid ${pid} stopped`));
    // The command only returns once the pid is gone, so this needs no wait of its
    // own — which is the assertion: a bound, not a sleep.
    assert.ok(!isProcessAlive(pid), 'the board process is gone when the command returns');
    await assert.rejects(() => fetch(url + '/'), 'and nothing answers on its port');
    assert.deepStrictEqual(traceFiles(), [], 'it took its trace with it');
  });

  it('names the sessions it ended, and the registry shows them ended', async () => {
    const root = makeProject();
    fs.writeFileSync(
      path.join(root, 'doc', 'backlog.md'),
      [
        '# Backlog',
        '',
        '## T-0001 · Major · Submitted for review',
        '- type: feature',
        '- status: review',
        '- created: 2026-01-01 00:00:00',
        '- closed: —',
        '- briefs: ',
        '',
        'The worker is done with it.',
        '',
      ].join('\n')
    );
    // A review session rather than a worker one: it runs in the project directory
    // and needs no `git worktree add`, so what this test spends its time on is
    // `stop` and not a repository. The command outlives nothing and prints
    // nothing — all it has to do is still be running when stop arrives.
    const { res: started, pid, url } = detach(root, [], {
      BRIEFBOARD_REVIEW_CMD: `"${process.execPath}" -e "setInterval(function () {}, 1000)"`,
    });
    assert.ok(pid, `${started.stdout}\n${started.stderr}`);

    const posted = await fetch(`${url}/api/task/T-0001/review`, { method: 'POST' });
    const body = await posted.text();
    assert.strictEqual(posted.status, 200, body);
    await waitFor(
      () => readRegistry(root).some((s) => s.id === 'T-0001' && s.status === 'running'),
      SPAWN_WAIT_BUDGET_MS,
      'the session to be recorded as running'
    );

    const res = runCli(root, ['stop']);

    assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    // The person typing this did not start that session and may not know it is
    // there, so the fact has to be in the output afterwards.
    assert.match(res.stdout, /1 session ended: T-0001 \(orchestrator\)/);
    assert.ok(!isProcessAlive(pid));
    // Read through readSessionRegistry, not off the raw file: the record on disk
    // may still say `running` — shutdown() documents exactly that, because a log
    // closed by the board rather than by the session ending leaves the write
    // unmade (T-0206) — and reconcileSession is what every reader applies to it.
    const record = readSessionRegistry(root).sessions.find((s) => s.id === 'T-0001');
    assert.ok(record, 'the session is in the registry');
    assert.strictEqual(record.status, 'interrupted', `stop ended it: ${JSON.stringify(record)}`);
    // And the session's own process really went with the board, which is the
    // substance of the claim: the registry is a record, not the fact.
    await waitFor(
      () => !isProcessAlive(record.pid),
      SPAWN_WAIT_BUDGET_MS,
      `the session process (pid ${record.pid}) to be gone`
    );
  });

  it('refuses a board that does not answer, exits non-zero, and kills nothing', async () => {
    const root = makeProject();
    const stranger = liveStranger();
    // A trace naming a live process that is not a board, at a port nothing serves:
    // exactly the shape a reused pid leaves behind. The port is a real one that
    // was released, so the refusal comes from the network stack rather than from
    // a timeout — which is what a board that is gone actually looks like.
    writeTrace(root, stranger, { port: await freePort() });

    const res = runCli(root, ['stop']);

    assert.strictEqual(res.status, BOARD_EXITS['board-unreachable'], `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /did not answer/);
    assert.match(res.stderr, /nothing was killed and nothing was stopped/);
    // The load-bearing assertion of this whole card: a stop that reported success
    // while orphaning the process would be worse than having no detach mode.
    assert.ok(isProcessAlive(stranger), 'the process it could not reach is still running');
  });

  it('will not choose between two boards, and stops neither', async () => {
    const root = makeProject();
    const first = detach(root);
    const second = detach(root);
    assert.ok(first.pid && second.pid, `${first.res.stdout}${second.res.stdout}`);
    assert.notStrictEqual(first.pid, second.pid);

    const status = runCli(root, ['status']);
    assert.match(status.stdout, new RegExp(`pid ${first.pid}\\b`));
    assert.match(status.stdout, new RegExp(`pid ${second.pid}\\b`));

    const res = runCli(root, ['stop']);

    assert.strictEqual(res.status, BOARD_EXITS['ambiguous-board'], `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /2 boards are running for this project/);
    assert.match(res.stderr, /Nothing was stopped/);
    assert.ok(isProcessAlive(first.pid), 'the first board is untouched');
    assert.ok(isProcessAlive(second.pid), 'the second board is untouched');

    // And named, it stops that one and only that one.
    const one = runCli(root, ['stop', '--pid', String(first.pid)]);
    assert.strictEqual(one.status, 0, `${one.stdout}\n${one.stderr}`);
    assert.ok(!isProcessAlive(first.pid));
    assert.ok(isProcessAlive(second.pid), 'the board that was not named keeps running');
  });

  it('says there is no board rather than failing silently, and exits with the shared code', () => {
    const root = makeProject();

    const res = runCli(root, ['stop']);

    assert.strictEqual(res.status, BOARD_EXITS['no-board']);
    assert.match(res.stderr, /no board is running for this project/);
    assert.match(res.stderr, /Nothing was stopped/);
  });
});

describe('the exit vocabulary is one table (T-0319, T-0326)', () => {
  it('is the same numbers the dispatch commands use, read from one place', () => {
    // The proof that `stop` did not invent a second numbering: the CLI's exit for
    // "no board" and task.mjs's are read from the same object, and the three
    // shared meanings keep the numbers T-0319 gave them.
    assert.strictEqual(BOARD_EXITS['no-board'], 2);
    assert.strictEqual(BOARD_EXITS['board-unreachable'], 3);
    assert.strictEqual(BOARD_EXITS['ambiguous-board'], 4);
    const source = fs.readFileSync(path.join(__dirname, '..', 'tools', 'task.mjs'), 'utf8');
    assert.match(
      source,
      /BOARD_EXITS: DISPATCH_EXITS \} = require\('\.\.\/server\/boardstatus\.js'\)/,
      'task.mjs must read the table rather than keep a copy of it'
    );
    // Every number is distinct: a reason that reused another's code would make
    // two different outcomes indistinguishable to a script.
    const codes = Object.values(BOARD_EXITS);
    assert.strictEqual(new Set(codes).size, codes.length);
    assert.ok(!codes.includes(0) && !codes.includes(1), '0 is success and 1 is a usage error');
  });
});

describe('the documents describe the three commands and claim only what is measured', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  for (const doc of ['README.md', 'doc/guide/guide.en.md']) {
    it(`${doc} documents serve --detach, status and stop`, () => {
      const text = read(doc);
      assert.match(text, /briefboard serve --detach/, 'the detach mode');
      assert.match(text, /briefboard status/, 'the status command');
      assert.match(text, /briefboard stop/, 'the stop command');
    });

    it(`${doc} names the platforms claimed and says a detached board holds its workers`, () => {
      const text = read(doc);
      // T-0203: the crash-path sweep has never run on macOS, so the documents
      // claim Windows and Linux and not "any platform".
      assert.match(text, /Windows and Linux/, 'the platforms the project measures');
      // The half a reader must not have to infer: an unwatched board is not an
      // idle one.
      assert.match(
        text,
        /holds[^.]*sessions[^.]*until (it is|you) stop/i,
        'that a detached board keeps its agent sessions until it is stopped'
      );
    });

    // Which project the command acts on, in the document a reader believes
    // instead of the banner. Both said the opposite of the rule until T-0378 —
    // "no `AGENTBOARD_ROOT` to remember" — while `agents/WORKER.md` and both
    // guides have agent sessions run with that variable set to the SHARED
    // checkout, so the sentence was wrong exactly where somebody acts on it.
    it(`${doc} says which project \`serve\` acts on`, () => {
      const text = read(doc);
      assert.match(
        text,
        /for the project `AGENTBOARD_ROOT`/,
        'the document has to say that the variable names the project `serve` acts on'
      );
      // `\s+`, because the guide wrapped this sentence across two lines and a
      // pattern without it passed the old text — measured, not assumed.
      assert.doesNotMatch(
        text,
        /no\s+`AGENTBOARD_ROOT` to remember/,
        'and the sentence that said the cwd always wins may not come back'
      );
    });

    // The path is not decoration in these two documents: it is where a reader is
    // sent when a board did not come up, so a document naming a file nothing
    // writes any more sends them to an empty directory (T-0378).
    it(`${doc} sends the reader to the log the code really writes`, () => {
      const text = read(doc);
      assert.match(text, /~\/\.briefboard\/logs\//, "briefboard's own directory, where the log goes now");
      assert.doesNotMatch(
        text,
        /\.briefboard\/boards\/serve\.log/,
        'and not the path inside the project, which is half of what pinned it'
      );
    });
  }
});

// T-0375: a detached board correctly outlives its project, and used to outlive
// the only record that it existed. Seven of them did, for more than a day: their
// registry lived in the worktree, the worktree was deleted when the card merged,
// and `briefboard stop` had no directory left to read. They shut down cleanly
// through POST /api/shutdown once they had been found by hand with `netstat` —
// the lifecycle was right, the way back to it was missing.
//
// Everything here is end to end, through the CLI, and every command that has to
// reach an orphan is run from a DIRECTORY THAT IS NOT THE PROJECT: a fix that
// only works while you can still cd into the project is not a fix for this.
describe('a board whose project is removed is still reachable (T-0375)', () => {
  /**
   * Removes the project of a RUNNING board — the whole of it, and this now
   * succeeds.
   *
   * It could not when T-0375 was written, and the staging it needed is worth
   * remembering: a live process pins its own working directory on Windows, and
   * the detached board's was the project — so `rm -rf` took what it could and
   * died with EPERM on the directory itself, with `doc/backlog.md`, which the
   * walk had not reached, still standing. That removal had to be staged piece by
   * piece to reach the state it was describing. T-0378 moved the board out (its
   * cwd is briefboardHome() now, and its log went with it), so the plain call
   * below is what a person's `rm -rf` does, and the assertion that it left
   * nothing is the assertion this file makes about that.
   *
   * `removeTree` rather than a bare `rmSync`: the CLI that started the board did
   * run with the project as its cwd, and Windows holds a vacated cwd for tens of
   * milliseconds after the process is gone (tests/helpers/rm.js). It waits that
   * out and nothing else — a directory a BOARD still holds is not released by
   * waiting, so the budget runs out and the teardown fails, which is exactly the
   * regression this is here to catch.
   *
   * The state the removal used to leave — a directory that is there and holds no
   * backlog — is not lost with the staging: `not-a-project` stays reachable
   * whenever a board has started a SESSION, whose log is inside the project by
   * design, and tests/board-trace.test.js asserts all three project states
   * directly.
   */
  async function removeProject(root) {
    await removeTree(root);
    assert.strictEqual(
      fs.existsSync(root),
      false,
      'the project must really be gone, or this test proves nothing — and with it the ' +
        'project-local registry, whose emptiness is what left the board unreachable before T-0375'
    );
  }

  it('is listed, named with its project, and stopped — all from outside that project', async () => {
    const root = makeProject();
    const { res: started, pid, url } = detach(root);
    assert.ok(pid, `${started.stdout}\n${started.stderr}`);
    const away = elsewhere();

    await removeProject(root);
    assert.ok(isProcessAlive(pid), 'and the board is still running — that is the good half, untouched');

    const listed = runCli(away, ['status', '--all-projects']);
    assert.strictEqual(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
    assert.match(listed.stdout, new RegExp(`pid ${pid}\\b`), `the orphan must be in the listing: ${listed.stdout}`);
    assert.ok(listed.stdout.includes(root), 'and named with the project it serves, so it can be recognised');
    // The detection the card asks for: the listing says this board is serving
    // something that is not there, and prints the command that reaches it.
    //
    // `is gone` exactly, since T-0378: a board that has started no session holds
    // nothing inside its project, so the removal above completed and the state
    // is `missing` rather than the `not-a-project` a half-removal used to leave.
    // Accepting either would let a project that survived its own removal pass.
    assert.match(listed.stdout, /its project directory is gone/);
    assert.match(listed.stdout, new RegExp(`briefboard stop --pid ${pid} --all-projects`));

    // It really is up, not merely on a list: a pid is not an answer (T-0325).
    const answer = await fetch(url + '/');
    await answer.arrayBuffer();
    assert.strictEqual(answer.status, 200);

    const stopped = runCli(away, ['stop', '--pid', String(pid), '--all-projects']);

    assert.strictEqual(stopped.status, 0, `${stopped.stdout}\n${stopped.stderr}`);
    assert.match(stopped.stdout, new RegExp(`board pid ${pid} stopped`));
    // The command returns only once the pid is gone, so this needs no wait of its
    // own — the bound IS the assertion.
    assert.ok(!isProcessAlive(pid), 'the board process is gone when the command returns');
    await assert.rejects(() => fetch(url + '/'), 'and nothing answers on its port');
    assert.deepStrictEqual(traceFiles(), [], 'it took its entry with it');
  });

  // The refusal is the other half of the mechanism: without it a mistyped pid
  // would stop somebody else's board, and the person would find out from the
  // board that went missing. What the old message did not have is the way
  // through — which is what left the orchestrator with `netstat`.
  it('refuses a board of another project from here, and names the command that reaches it', () => {
    const root = makeProject();
    const { res: started, pid } = detach(root);
    assert.ok(pid, `${started.stdout}\n${started.stderr}`);
    const away = elsewhere();

    const res = runCli(away, ['stop', '--pid', String(pid)]);

    assert.strictEqual(res.status, BOARD_EXITS['no-board'], `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, new RegExp(`pid ${pid} is a board for`));
    assert.ok(res.stderr.includes(root), 'the project it really belongs to is named');
    assert.match(res.stderr, new RegExp(`briefboard stop --pid ${pid} --all-projects`));
    assert.match(res.stderr, /Nothing was stopped/);
    assert.ok(isProcessAlive(pid), 'and the board it refused to stop is untouched');
  });

  // `--all-projects` says WHERE to look, never WHAT to stop. The one reading a
  // person might expect of `stop --all-projects` is the one thing this command
  // must never do, so it is refused as a usage error before any board is found.
  it('will not read --all-projects as "stop all of them"', async () => {
    const root = makeProject();
    const { res: started, pid } = detach(root);
    assert.ok(pid, `${started.stdout}\n${started.stderr}`);

    const res = runCli(elsewhere(), ['stop', '--all-projects']);

    assert.strictEqual(res.status, 1, `a usage error, not a board outcome: ${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /name the board with --pid/);
    assert.match(res.stderr, /Usage: briefboard/);
    assert.ok(isProcessAlive(pid), 'and nothing was stopped');
  });

  // The project-scoped answer is not allowed to become "there is nothing
  // anywhere": since the registry is machine-wide, those are different answers,
  // and the second one is what an orphan breaks.
  it('points from an empty project-scoped answer at the listing that is not empty', () => {
    const root = makeProject();
    const { res: started, pid } = detach(root);
    assert.ok(pid, `${started.stdout}\n${started.stderr}`);

    const res = runCli(elsewhere(), ['status']);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /no board is running for this project/);
    assert.doesNotMatch(res.stdout, new RegExp(`pid ${pid}\\b`), 'still not this project\'s board');
    assert.match(res.stdout, /briefboard status --all-projects/);
  });

  // A stale entry is still never a running board — the rule the whole registry
  // rests on, asserted at the machine-wide reading it now also has to hold for.
  it('never reports a stale entry as a running board, and clears it out', () => {
    const gone = deadPid();
    const file = writeTrace(makeProject(), gone);
    assert.ok(fs.existsSync(file), 'the file is there before the command runs');

    const res = runCli(elsewhere(), ['status', '--all-projects']);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, new RegExp(`pid ${gone}\\b`));
    assert.match(res.stdout, /no board is running on this machine/);
    assert.ok(!fs.existsSync(file), 'and the entry it judged dead is removed');
  });
});

// T-0378: what a detached board holds while it runs. Measured on Windows 11,
// node v24.18.0, 2026-08-25: a board that stood in its project made
// `fs.rmSync(project, { recursive: true, force: true })` throw EPERM — and node
// stops at the FIRST thing it may not delete, so what was left behind was not a
// refused removal but a half-done one: an empty-looking project root, a
// `.briefboard` directory, and `doc/backlog.md` still there because the walk
// never reached it. That debris reads as a project. `git worktree remove` on a
// worktree whose board is still running is the same failure, in the
// orchestrator's own cleanup path (ORCHESTRATOR.md §7).
//
// The pin is the WORKING DIRECTORY, and that was measured too rather than shared
// out between the two things a board held (2026-08-26): with the log put back
// inside the project and only the cwd moved, the removal succeeded — libuv opens
// with share-delete, so an open file inside a directory does not hold it. The log
// moved for its own reasons (see DETACH_LOG in bin/briefboard-init.mjs), and the
// second test below is about those rather than about this one.
describe('a detached board holds nothing inside the project it serves (T-0378)', () => {
  it('lets its project be removed in one call, completely, and runs on', async () => {
    const root = makeProject();
    const away = elsewhere();
    // Started from OUTSIDE the project and pointed at it with AGENTBOARD_ROOT —
    // two assertions in one setup. The board is filed under `root` all the same,
    // so the project really is an INPUT rather than something the process infers
    // from where it stands; and no process in this test has ever had the project
    // as its cwd, so the board is the only thing that could be holding it and the
    // single `rmSync` below cannot be waiting out somebody else's released cwd
    // (tests/helpers/rm.js measures that lag at up to 21 s under load).
    const { res: started, pid, url } = detach(away, [], { AGENTBOARD_ROOT: root });
    assert.ok(pid, `${started.stdout}\n${started.stderr}`);
    assert.ok(started.stdout.includes(`project ${root}`), `the project it was given: ${started.stdout}`);

    // One call, no staging, no retries: `rm -rf` as a person types it.
    fs.rmSync(root, { recursive: true, force: true });

    assert.strictEqual(fs.existsSync(root), false, 'nothing of the project may be left standing');
    assert.ok(isProcessAlive(pid), 'and the board is still running: detaching is what that is for');
    // Still up, not merely still listed — a pid is not an answer (T-0325).
    const answer = await fetch(url + '/');
    await answer.arrayBuffer();
    assert.strictEqual(answer.status, 200);

    const listed = runCli(away, ['status', '--all-projects']);
    assert.strictEqual(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
    assert.match(listed.stdout, new RegExp(`pid ${pid}\\b`), `it must still be findable: ${listed.stdout}`);
    assert.ok(listed.stdout.includes(root), 'and named with the project it was serving');

    const stopped = runCli(away, ['stop', '--pid', String(pid), '--all-projects']);
    assert.strictEqual(stopped.status, 0, `${stopped.stdout}\n${stopped.stderr}`);
    assert.ok(!isProcessAlive(pid), 'and it stops the same way it always did');
  });

  it('gives every launch a log of its own, outside the project, at the path it printed', () => {
    const root = makeProject();
    const first = detach(root);
    const second = detach(root);
    assert.ok(first.pid && second.pid, `${first.res.stdout}${second.res.stdout}`);

    const files = [logPathOf(first.res), logPathOf(second.res)];

    assert.notStrictEqual(files[0], files[1], 'two boards must not be handed one file');
    for (const file of files) {
      // The path PRINTED is the path WRITTEN: rendered relative to a project it is
      // no longer under, it would be a climb through ../.. that nobody can type.
      assert.ok(path.isAbsolute(file), `a path a reader can use as printed: ${file}`);
      assert.ok(fs.existsSync(file), `${file} must be the file the board is writing to`);
      assert.strictEqual(path.dirname(file), logsDir(), "in briefboard's own directory");
      assert.ok(path.relative(root, file).startsWith('..'), `${file} must be outside the project`);
    }
    // The old path, which is what an open handle inside the project looked like.
    assert.strictEqual(
      fs.existsSync(path.join(legacyDirFor(root), 'serve.log')),
      false,
      'and nothing is opened inside the project any more'
    );
    // Not interleaved, asserted on something only that board could have written:
    // each prints the path of its own registry entry, which is named after its pid.
    const [textA, textB] = files.map((f) => fs.readFileSync(f, 'utf8'));
    assert.ok(textA.includes(`${first.pid}.json`), `the first board's log is its own: ${textA}`);
    assert.ok(textB.includes(`${second.pid}.json`), `the second board's log is its own: ${textB}`);
    assert.ok(!textA.includes(`${second.pid}.json`), 'and holds nothing of the other board');
    assert.ok(!textB.includes(`${first.pid}.json`), 'in either direction');
  });
});

// T-0378: which project `briefboard serve` acts on. The detached child is only
// the CONSUMER of this rule — it is started in a directory that is not a project
// and told which one it serves through AGENTBOARD_ROOT — while the rule belongs
// to `serve`, and it is the rule the guide and the README describe. Before this
// card the variable could decide nothing: serve() overwrote it from its own cwd
// on the way in, so the cwd always won.
//
// The environment where that matters already exists: agents/WORKER.md and both
// guides have a session run with AGENTBOARD_ROOT pointing at the SHARED checkout,
// so a worker in its own worktree that types `briefboard serve` is exactly the
// case these three assertions are about.
describe('which project `briefboard serve` acts on (T-0378)', () => {
  // Read off a real run rather than from the function: the banner is printed
  // before the server is loaded, so a port that is already taken is enough to see
  // the resolution and to be sure nothing was started — `serve` refuses to move
  // off an explicit port (server/listen.js), says so, and exits.
  function serveResolvesTo(cwd, port, env = {}) {
    const res = runCli(cwd, ['serve', '--port', String(port)], env);
    assert.match(res.stderr, /is already in use/, `no board may be left running: ${res.stdout}
${res.stderr}`);
    const m = /^briefboard serve - project (.+)$/m.exec(res.stdout);
    assert.ok(m, `the command must name the project it resolved: ${res.stdout}
${res.stderr}`);
    return m[1].trim();
  }

  it('takes AGENTBOARD_ROOT when it is set, and the current directory when it is not', async () => {
    const root = makeProject();
    const away = elsewhere();
    const taken = await occupyPort();
    cleanups.push(() => taken.close());

    assert.strictEqual(
      serveResolvesTo(root, taken.port),
      root,
      'unset: the project is the directory you are standing in, as it always was'
    );
    assert.strictEqual(
      serveResolvesTo(away, taken.port, { AGENTBOARD_ROOT: root }),
      root,
      'set: the project it names wins over the directory the command was run from'
    );
    // Whitespace, not the empty string: `path.resolve("   ")` is a real path
    // under the cwd, so a check that only asked whether the variable was defined
    // would resolve a project nobody named and pass this line by accident.
    assert.strictEqual(
      serveResolvesTo(away, taken.port, { AGENTBOARD_ROOT: '   ' }),
      away,
      'set to nothing: back to the current directory, not to a path made of spaces'
    );
  });
});
