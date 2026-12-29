'use strict';

// T-0356. `spawnSync` gives this process no turn until the child has exited, so
// a briefboard CLI child that asks an in-process fixture anything deadlocks: the
// request cannot be answered and the child cannot exit. It does not read as a
// deadlock — the child ends at its OWN deadline, and the test reports a request
// that took twenty seconds, which reads as a slow endpoint.
//
// helpers/sync-spawn.js refuses the shape instead, and is installed from
// helpers/env.js so that no test file has to know it exists. This file is the
// self-test that rule needs: a guard nobody has watched fail is exactly the
// defect the card is about. Three things are asserted —
//
//   1. it fires, on the real shape, through the helper a test really uses;
//   2. it stays silent on everything else, so it is not a rule people route
//      around (a git child, a node -e child, a held port, a closed fixture);
//   3. the shape it refuses really does deadlock, and really does present as a
//      slow endpoint — measured in a child process, where the guard is absent.
//
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const { CLI_PATH, runCli, runCliAsync, makeTmpRoot } = require('./helpers/task-cli.js');
const { occupyPort } = require('./helpers/board.js');
const { repoScriptIn, servingPorts, deadlockRefusal } = require('./helpers/sync-spawn.js');
const { tempDir } = require('./helpers/tmp.js');
const { fetch, waitForExit } = require('./helpers/bounded.js');

const REFUSAL = /would deadlock/;

const fixtures = [];

afterEach(async () => {
  while (fixtures.length) await fixtures.pop()();
});

/** An http fixture on a kernel-assigned port, closed again by afterEach. */
function fixture(handler = (req, res) => res.end('answered')) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      fixtures.push(() => new Promise((done) => server.close(done)));
      resolve(server.address().port);
    });
  });
}

// ---------- what the guard reads ----------

describe('the guard recognises a briefboard child and nothing else (T-0356)', () => {
  it('a node child running a file from this repository is one', () => {
    assert.strictEqual(repoScriptIn(process.execPath, [CLI_PATH, 'add']), 'tools/task.mjs');
    assert.strictEqual(repoScriptIn('node', [path.join(__dirname, '..', 'server', 'server.js')]), 'server/server.js');
    // The shape tests/screenshot-cli.test.js spawns: a `--import` shim given as
    // a file:// URL, and the program after it. The URL is not a path — resolved
    // as one it lands inside this repository and would answer for the whole
    // call — so it is skipped and the real program is found.
    const shim = pathToFileURL(path.join(tempDir('briefboard-guard-shim-'), 'shim.mjs')).href;
    assert.strictEqual(repoScriptIn('node', ['--import', shim, CLI_PATH]), 'tools/task.mjs');
    assert.strictEqual(repoScriptIn('node', ['--import', shim]), null, 'a shim of nobody\'s is not our program');
  });

  it('and these are not', () => {
    assert.strictEqual(repoScriptIn('git', ['status']), null, 'git dials nothing of ours');
    assert.strictEqual(repoScriptIn('powershell.exe', ['-Command', 'Expand-Archive']), null);
    assert.strictEqual(repoScriptIn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']), null);
    // A file of the same name somewhere else is a different file. Without this
    // the rule would fire on the shims tests/screenshot-cli.test.js writes into
    // a temp directory, which are nobody's program but that test's.
    assert.strictEqual(repoScriptIn(process.execPath, [path.join(tempDir('briefboard-guard-'), 'task.mjs')]), null);
    assert.strictEqual(repoScriptIn(process.execPath, [CLI_PATH.replace(/\.mjs$/, '.txt')]), null);
  });

  it('and a refusal needs BOTH halves, so neither alone is a rule', async () => {
    // No fixture: our own CLI is fine to run synchronously, and almost every
    // file in this suite does.
    assert.deepStrictEqual(servingPorts(), []);
    assert.strictEqual(deadlockRefusal(process.execPath, [CLI_PATH, 'add']), null);

    const port = await fixture();
    assert.deepStrictEqual(servingPorts(), [port]);
    // A fixture, but not our child.
    assert.strictEqual(deadlockRefusal('git', ['status']), null);
    // Both.
    assert.match(deadlockRefusal(process.execPath, [CLI_PATH, 'add']), REFUSAL);
  });

  it('the message names the port, the program and the way out', async () => {
    const port = await fixture();
    const said = deadlockRefusal(process.execPath, [CLI_PATH, 'add']);
    assert.match(said, new RegExp(String(port)), 'a reader has to be told which fixture is stranded');
    assert.match(said, /tools\/task\.mjs/);
    assert.match(said, /runCliAsync/, 'a refusal that names no way out is a wall');
  });
});

// ---------- the guard firing ----------

describe('the deadlocking shape cannot be written any more (T-0356)', () => {
  it('a synchronous CLI run while a fixture listens is refused, not run', async () => {
    const root = makeTmpRoot();
    await fixture();
    // Through the helper a CLI test really uses, not only through the raw call:
    // runCli() is documented as never throwing, and this is the one thing that
    // gets past that — because the alternative is a test that measures nothing.
    assert.throws(() => runCli(root, ['add', '--type', 'bug', '--priority', 'Major', '--title', 'x']), REFUSAL);
    assert.throws(() => spawnSync(process.execPath, [CLI_PATH, '--help']), REFUSAL);
    // execFileSync blocks the loop exactly as spawnSync does, so it is covered too.
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--help']), REFUSAL);
  });

  it('and the child is never started — the refusal is before the spawn, not after it', async () => {
    const root = makeTmpRoot();
    await fixture();
    assert.throws(() => runCli(root, ['add', '--type', 'bug', '--priority', 'Major', '--title', 'x']), REFUSAL);
    // The CLI writes doc/backlog.md on `add`. A guard that refused after running
    // the child would leave that file behind, and the test above would pass just
    // the same (T-0182).
    assert.strictEqual(fs.existsSync(path.join(root, 'doc', 'backlog.md')), false, 'the child ran anyway');
  });

  it('with nothing listening the same call runs, which is how the rest of the suite works', () => {
    const root = makeTmpRoot();
    assert.deepStrictEqual(servingPorts(), []);
    const res = runCli(root, ['add', '--type', 'bug', '--priority', 'Major', '--title', 'x']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout.trim(), /^T-\d{4}$/);
  });

  it('and it runs again once the fixture has closed', async () => {
    const root = makeTmpRoot();
    await fixture();
    // The close is in a `finally` because this case takes the fixture down
    // itself rather than leaving it to afterEach: without that, the assertion
    // failing would leave a listening server behind and the node:test process
    // would never exit — which is how this file behaved the first time the
    // guard was mutated to prove it fires, reporting six red cases and then
    // hanging for good instead of finishing.
    try {
      assert.throws(() => runCli(root, ['--help']), REFUSAL);
    } finally {
      await fixtures.pop()();
    }
    // The tracking follows the server down as well as up; otherwise the first
    // fixture in a file would refuse every synchronous run after it for good.
    assert.deepStrictEqual(servingPorts(), []);
    assert.strictEqual(runCli(root, ['--help']).status, 0);
  });

  it('a port merely held is not a fixture: it needs no turn to go on being held', async () => {
    const root = makeTmpRoot();
    const held = await occupyPort();
    try {
      // helpers/board.js holds ports this way to prove "already in use". A guard
      // that counted them would refuse the CLI tests that check that message.
      assert.deepStrictEqual(servingPorts(), []);
      assert.strictEqual(runCli(root, ['--help']).status, 0);
    } finally {
      await held.close();
    }
  });

  it('a child that is not ours still runs while a fixture listens', async () => {
    await fixture();
    // git is spawned synchronously all over this suite and dials nothing of
    // ours. Refusing it would buy nothing and cost a pile of false alarms.
    assert.strictEqual(spawnSync('git', ['--version'], { encoding: 'utf8' }).status, 0);
    assert.strictEqual(spawnSync(process.execPath, ['-e', 'process.exit(0)']).status, 0);
  });

  it('the way out really works: the async run reaches the fixture and is answered', async () => {
    const asked = [];
    const port = await fixture((req, res) => {
      asked.push(req.url);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const root = makeTmpRoot();

    // Not the CLI — that would need a whole board's worth of fixture — but the
    // same relationship: a child of this process asking this process, run the
    // way the refusal above tells people to run it. Without this case the guard
    // could be refusing a shape that has no working alternative at all.
    const res = await runCliAsync(root, ['--help']);
    assert.strictEqual(res.status, 0, res.stderr);

    const answer = await fetch(`http://127.0.0.1:${port}/api/board`).then((r) => r.json());
    assert.deepStrictEqual(answer, { ok: true });
    assert.deepStrictEqual(asked, ['/api/board'], 'the fixture answered while the loop was free');
  });
});

// ---------- the shape really does deadlock ----------

// The guard is installed in THIS process, so the deadlock cannot be staged here
// any more. It is staged one process out, where the guard is absent: a plain
// script with an http server that spawnSyncs a child which asks it for an
// answer, and then asks the very same server itself once the loop is free.
//
// Both halves matter. That the child gets nothing is the deadlock; that the
// server answers the identical request a moment later is what proves the server
// was healthy all along, and that "slow endpoint" was never the right reading.
const DEADLOCK_SCRIPT = `
'use strict';
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('answered');
});
server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const ask = "fetch('http://127.0.0.1:" + port + "/').then(r => r.text()).then(t => console.log(t))";
  const started = Date.now();
  const child = spawnSync(process.execPath, ['-e', ask], {
    encoding: 'utf8',
    timeout: Number(process.env.CHILD_DEADLINE_MS),
  });
  const blocked = {
    ms: Date.now() - started,
    status: child.status,
    code: child.error && child.error.code,
    stdout: child.stdout,
  };
  const free = await fetch('http://127.0.0.1:' + port + '/').then((r) => r.text());
  console.log(JSON.stringify({ blocked, free }));
  server.close();
});
`;

describe('the shape the guard refuses is a deadlock, and reads as a slow endpoint (T-0356)', () => {
  it('the child gets no answer, and the same server answers the moment the loop is free', async () => {
    const script = path.join(tempDir('briefboard-deadlock-'), 'stage.js');
    fs.writeFileSync(script, DEADLOCK_SCRIPT, 'utf8');
    // Short on purpose: it is a deadline the staging WANTS to reach, so it may
    // not be one of the suite's real budgets. The real CLI's is twenty seconds,
    // which is the number that makes this read as slowness.
    const deadlineMs = 2000;

    const proc = spawn(process.execPath, [script], {
      env: { ...process.env, CHILD_DEADLINE_MS: String(deadlineMs) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (c) => (stdout += c.toString()));
    proc.stderr.on('data', (c) => (stderr += c.toString()));
    assert.strictEqual(await waitForExit(proc), 0, `the staging itself failed: ${stderr}`);

    const { blocked, free } = JSON.parse(stdout);

    // The deadlock. The request never reached a server that could answer it.
    assert.doesNotMatch(blocked.stdout, /answered/, 'the child was answered: there is no deadlock to guard against');
    // And how it presents: not as an error anyone would read as a deadlock, but
    // as the child's own deadline running out, with both pipes empty.
    assert.strictEqual(blocked.status, null, `the child exited normally: ${JSON.stringify(blocked)}`);
    assert.strictEqual(blocked.code, 'ETIMEDOUT');
    assert.ok(blocked.ms >= deadlineMs, `it gave up before its own deadline: ${blocked.ms}ms`);

    // The half that names the cause. Same server, same request, one turn of the
    // event loop later — so nothing was ever slow, and the endpoint was never
    // the problem.
    assert.strictEqual(free, 'answered', 'the fixture was broken, not blocked; this proves nothing about spawnSync');
  });
});
