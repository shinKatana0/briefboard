'use strict';

// What persist() does when it cannot have the registry lock (T-0385).
//
// Losing the lock means another board is writing, so writing anyway is exactly
// the lost update the lock was added to remove. The decision is therefore: drop
// this write, say so, and try again shortly — and none of that may reach the
// session it describes or the exit code the board is leaving with, which is the
// constraint removeBoardTrace() already reasons about in server/trace.js.
//
// Its own file because of the budget below: parser.js reads
// BRIEFBOARD_LOCK_TIMEOUT_MS once at load, and every test here has to spend it.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Set BEFORE requiring parser.js (through sessions.js): the acquire budget is
// read once at load. Each timeout below is spent in sleepSync, in this process,
// so the default 5 s would cost the file half a minute of a frozen event loop.
process.env.BRIEFBOARD_LOCK_TIMEOUT_MS = '150';

const { waitFor, SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeTree } = require('./helpers/rm.js');
const {
  createSessionRunner,
  REGISTRY_FILE,
  REGISTRY_VERSION,
  PERSIST_RETRY_MS,
  PERSIST_RETRY_MAX,
} = require('../server/sessions.js');

const SESSIONS_PATH = path.join(__dirname, '..', 'server', 'sessions.js');
const LOCK_TIMEOUT_MS = '150';

const roots = [];
const runners = [];
const children = [];
const timers = [];

function makeProject() {
  const root = tempDir('briefboard-registry-timeout-');
  roots.push(root);
  return root;
}

function registryFile(project) {
  return path.join(project, '.briefboard', 'sessions', REGISTRY_FILE);
}

const SEEDED =
  JSON.stringify({ version: REGISTRY_VERSION, sessions: [], history: [], dropped: {} }, null, 2) +
  '\n';

/** A registry with known bytes, and a fresh foreign lock nobody will release. */
function seedLocked(project) {
  const file = registryFile(project);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SEEDED);
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, `123456 ${Date.now()}\n`);
  // withFileLock steals a lock older than LOCK_STALE_MS (10 s) and a spawn can
  // take 15.7 s under four concurrent suites (helpers/wait.js), so a lock left to
  // age would be stolen and the test would pass for the wrong reason.
  const timer = setInterval(() => {
    const now = new Date();
    try {
      fs.utimesSync(lock, now, now);
    } catch {
      /* released or stolen: the answer under test is already decided */
    }
  }, 1000);
  timers.push(timer);
  return { file, lock, release: () => clearInterval(timer) };
}

function makeRunner(project, options = {}) {
  const logged = { warn: [], error: [] };
  const runner = createSessionRunner({
    project,
    command: `"${process.execPath}" -e "setTimeout(function () {}, 60000)"`,
    scanIntervalMs: 0,
    logger: {
      warn: (m) => logged.warn.push(String(m)),
      error: (m) => logged.error.push(String(m)),
      log: () => {},
    },
    ...options,
  });
  runners.push(runner);
  runner.logged = logged;
  return runner;
}

afterEach(async () => {
  for (const timer of timers.splice(0)) clearInterval(timer);
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown()));
  for (const child of children.splice(0)) child.kill();
  while (roots.length) await removeTree(roots.pop());
});

describe('persist() that cannot take the registry lock (T-0385)', () => {
  it('writes nothing at all rather than writing on a stale snapshot', async () => {
    const project = makeProject();
    const { file } = seedLocked(project);

    const started = await makeRunner(project).startSession('T-0001');

    assert.strictEqual(started.started, true, 'the session still starts: the registry is bookkeeping');
    assert.strictEqual(
      fs.readFileSync(file, 'utf8'),
      SEEDED,
      'a persist that lost the lock wrote anyway — which is the lost update the lock exists to stop'
    );
  });

  it('does not throw out of persist(): the session start answers normally', async () => {
    const project = makeProject();
    seedLocked(project);

    // A throw from persist() would come out of startSession as a rejection, and
    // the caller here is an HTTP handler: the board would answer 500 for a
    // session that did start.
    const started = await makeRunner(project).startSession('T-0001');
    assert.strictEqual(started.started, true);
    assert.strictEqual(typeof started.pid, 'number');
  });

  it('says which record is now invisible to the check that guards a dispatch', async () => {
    const project = makeProject();
    seedLocked(project);
    const runner = makeRunner(project);

    await runner.startSession('T-0001');

    const said = runner.logged.error.join('\n');
    assert.match(said, /could not acquire lock/, 'the reason is the lock, and it is named');
    // The consequence, not just the failure: a running record that never reached
    // the file is a session runningElsewhere() cannot see, which is this card's
    // own failure mode arriving by another road.
    assert.match(said, /T-0001/, 'the message names the session whose record did not reach the file');
    assert.match(said, /tools\/task\.mjs sessions/, 'and where that record was supposed to be read');
  });

  it('tries again by itself, so a lock held for a moment costs no record', async () => {
    const project = makeProject();
    const { file, lock, release } = seedLocked(project);
    const runner = makeRunner(project);

    await runner.startSession('T-0001');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), SEEDED, 'the first attempt wrote nothing');

    // The other board finishes. Nothing else happens to this session — no exit,
    // no scan (scanIntervalMs: 0), no second start — so the only thing that can
    // repair the registry is persist()'s own retry.
    release();
    fs.unlinkSync(lock);

    const budget = PERSIST_RETRY_MS * (PERSIST_RETRY_MAX + 1) + SPAWN_WAIT_BUDGET_MS;
    await waitFor(
      () => {
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        return stored.sessions.some((r) => r.id === 'T-0001' && r.status === 'running');
      },
      budget,
      'the deferred retry to write the record the lock timeout dropped'
    );
  });

  it('leaves the board’s exit code alone', async () => {
    const project = makeProject();
    seedLocked(project);

    // A whole board process, because the exit code is the thing under test: a
    // timeout escaping persist() would reject startSession, and an unhandled
    // rejection exits 1 where this process means to exit 7.
    const script = [
      "'use strict';",
      'const { createSessionRunner } = require(process.argv[1]);',
      'const runner = createSessionRunner({',
      '  project: process.argv[2],',
      '  command: process.argv[3],',
      '  scanIntervalMs: 0,',
      '  logger: { warn() {}, error(m) { console.error(m); }, log() {} },',
      '});',
      "runner.startSession('T-0001').then(() => process.exit(7));",
    ].join('\n');
    const child = spawn(
      process.execPath,
      [
        '-e',
        script,
        SESSIONS_PATH,
        project,
        // Short-lived on purpose: this board exits the moment the session has
        // started, and a session that outlived it would be a leftover of the
        // test's own making.
        `"${process.execPath}" -e "setTimeout(function () {}, 3000)"`,
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        env: { ...process.env, BRIEFBOARD_LOCK_TIMEOUT_MS: LOCK_TIMEOUT_MS },
      }
    );
    children.push(child);
    let failed = '';
    child.stderr.on('data', (chunk) => (failed += chunk));

    const code = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('the board never exited')), SPAWN_WAIT_BUDGET_MS);
      deadline.unref();
      child.once('error', reject);
      child.once('exit', (status) => {
        clearTimeout(deadline);
        resolve(status);
      });
    });

    assert.match(failed, /could not acquire lock/, 'the timeout did happen in that process');
    assert.strictEqual(code, 7, `the board exited with someone else’s code: ${failed}`);
  });
});
