'use strict';

// The address in a board's registry entry, and the two ways a peer that wrote
// one gets to spend something of ours (T-0397).
//
// Half of a project-scoped reading comes from `<project>/.briefboard/boards/` —
// the directory a briefboard from before T-0375 filed in, which is INSIDE the
// repository and so is a file any repository may ship. `judgeTrace()` used to
// take its `host` as any string, and boardOrigin() built `http://<host>:<port>`
// out of it for `briefboard stop` to POST to. One `@` in that field and the
// authority of that URL is not the host the entry appears to name.
//
// So the assertions here are mostly about what does NOT happen: no URL is built,
// nothing is dialled, and the answer of a peer that is dialled is not read
// without end. Each hostile value below is written with the byte in it rather
// than described, because a rule that is tested against a description is tested
// against the description.
//
// Run with: npm test  (or: node --test tests/board-host.test.js)

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { stopProcess } = require('./helpers/bounded.js');
const { removeTree } = require('./helpers/rm.js');
const { tempDir } = require('./helpers/tmp.js');
const { isProcessAlive } = require('../server/sessions.js');
const { HOST_REJECTED, boardsDir, legacyDirFor, readBoardTraces } = require('../server/trace.js');
const {
  BOARD_EXITS,
  boardOrigin,
  boardStatusReport,
  chooseBoard,
  describeBoard,
} = require('../server/boardstatus.js');

const BIN_PATH = path.join(__dirname, '..', 'bin', 'briefboard-init.mjs');

// The cap bin/briefboard-init.mjs keeps on an answer, read from nowhere: it is a
// constant inside an ESM entry point with no export, and a test that imported it
// would be asserting the number against itself anyway.
const CAP_BYTES = 1024 * 1024;

const cleanups = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
  // The machine registry is one directory for this whole file (helpers/env.js),
  // so an entry left behind is read by the next test as one of its own.
  fs.rmSync(boardsDir(), { recursive: true, force: true });
});

function makeProject() {
  // realpath: on macOS os.tmpdir() is a symlink, and the CLI prints the resolved
  // path that its own reading matched on.
  const root = fs.realpathSync(tempDir('briefboard-host-test-'));
  cleanups.push(() => removeTree(root));
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), '# Backlog\n');
  return root;
}

// An entry in the one directory a repository can ship: the pre-move registry,
// inside the project. This is the file the whole card is about.
function legacyEntry(root, pid, extra = {}) {
  const file = path.join(legacyDirFor(root), `${pid}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      trace: 1,
      pid,
      port: 4571,
      host: '127.0.0.1',
      project: root,
      version: '0.0.0',
      startedAt: new Date().toISOString(),
      ...extra,
    })
  );
  return file;
}

// A pid that is certainly alive and certainly not a board — the gate the card
// names: the entry's file must be called after a live process before any reader
// looks at what is inside it.
function liveStranger() {
  const child = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], { stdio: 'ignore' });
  cleanups.push(() => stopProcess(child));
  return child.pid;
}

// The board as every reader sees it, injected liveness and all: these assertions
// are about the ADDRESS in an entry, and spawning a process to prove a pid is
// alive would be paying for something else.
function onlyBoard(root) {
  const { boards } = readBoardTraces(root, { selfPid: -1, isAlive: () => true });
  assert.strictEqual(boards.length, 1, `exactly one entry: ${JSON.stringify(boards)}`);
  return boards[0];
}

// Spawned asynchronously, never spawnSync: the fixture below serves HTTP from
// THIS process, and a synchronous child would not give it a turn to answer the
// very request the test is about (helpers/sync-spawn.js, T-0356).
function runCli(root, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], { cwd: root, env: { ...process.env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

// A server that is not a board, standing in for whatever the CLI would reach if
// it dialled. It records every request, which is the assertion: a refusal that
// still made the request would be no refusal at all.
function listener(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url });
    handler(req, res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      cleanups.push(() => new Promise((done) => server.close(done)));
      resolve({ port: server.address().port, hits });
    });
  });
}

// Every shape that ends the authority of `http://<host>:<port>` early, or that
// moves it: the byte, and what it does when the string is pasted into a URL.
const HOSTILE_HOSTS = [
  ['a slash ends the authority', 'evil.example/x?'],
  ['a question mark folds the port into the query', 'evil.example?'],
  ['userinfo moves the authority past the @', 'nowhere.invalid@evil.example'],
  ['a space', 'evil.example '],
  ['a tab', 'evil.example\t'],
  ['a newline', 'evil.example\n'],
  ['a NUL byte', 'evil.example\u0000'],
  ['an escape byte', 'evil.example\u001b[31m'],
  ['a backslash, which some parsers read as a slash', 'evil.example\\x'],
  ['a colon that would be a second port', 'evil.example:1234'],
];

// And the addresses a board really records, which the rule must not cost: the
// four in the acceptance criteria, plus the two a board that bound every
// interface writes.
const ORDINARY_HOSTS = [
  ['127.0.0.1', 'http://127.0.0.1:4571', '127.0.0.1'],
  ['localhost', 'http://localhost:4571', 'localhost'],
  ['[::1]', 'http://[::1]:4571', '[::1]'],
  ['::1', 'http://[::1]:4571', '[::1]'],
  ['board-host-1.example.com', 'http://board-host-1.example.com:4571', 'board-host-1.example.com'],
  ['10.0.0.7', 'http://10.0.0.7:4571', '10.0.0.7'],
  ['0.0.0.0', 'http://127.0.0.1:4571', '127.0.0.1'],
  ['::', 'http://[::1]:4571', '[::1]'],
];

describe('a host in a board entry is a host (T-0397)', () => {
  for (const [what, host] of HOSTILE_HOSTS) {
    it(`refuses to build a URL from a host with ${what}`, () => {
      const root = makeProject();
      legacyEntry(root, 4242, { host });

      const board = onlyBoard(root);

      assert.strictEqual(board.pid, 4242, 'the entry is still read');
      assert.strictEqual(board.hostError, HOST_REJECTED, `${JSON.stringify(host)} must be refused`);
      assert.strictEqual(board.host, '', 'and it keeps no address');
      // The whole point of the card: no URL at all, rather than one whose
      // authority the repository chose.
      assert.strictEqual(boardOrigin(board), null);
    });
  }

  for (const [host, url, authority] of ORDINARY_HOSTS) {
    it(`still dials ${host}`, () => {
      const root = makeProject();
      legacyEntry(root, 4242, { host });

      const board = onlyBoard(root);

      assert.strictEqual(board.hostError, '', `${host} is an address a board records`);
      assert.strictEqual(boardOrigin(board), url);
      // Read back through the parser that decides where the request goes, so
      // this cannot pass on a string that merely looks right — `[[::1]]` did.
      assert.strictEqual(new URL(url).host, `${authority}:4571`);
    });
  }

  // A rule that refused everything would pass every assertion above about the
  // hostile values, so the two halves are counted against each other here.
  it('is a rule about the shape of a host, not a refusal of everything', () => {
    const root = makeProject();
    const accepted = ORDINARY_HOSTS.filter(([host]) => {
      legacyEntry(root, 4242, { host });
      return onlyBoard(root).hostError === '';
    });
    assert.strictEqual(accepted.length, ORDINARY_HOSTS.length);
  });

  it('lists the board all the same, with its address named as unusable', () => {
    const root = makeProject();
    const pid = liveStranger();
    legacyEntry(root, pid, { host: 'nowhere.invalid@evil.example' });

    const { lines, traced } = boardStatusReport(root);
    const text = lines.join('\n');

    // Hiding a board is worse than refusing to dial it — the rule T-0388 and
    // T-0415 settled for a bad logPath.
    assert.deepStrictEqual(traced.map((b) => b.pid), [pid]);
    assert.match(text, new RegExp(`a board is running for this project: pid ${pid}\\b`));
    assert.match(text, /at an address that cannot be used/);
    assert.match(text, new RegExp(HOST_REJECTED));
    // The value is the untrusted string; naming the reason does not mean echoing
    // it to a terminal (that class is T-0432's).
    assert.doesNotMatch(text, /evil\.example/);
    assert.match(describeBoard(traced[0]), /at an address that cannot be used/);
  });

  it('is the third refusal and not the first: the board is found, and has no URL', () => {
    const root = makeProject();
    const pid = liveStranger();
    legacyEntry(root, pid, { host: 'evil.example/x?' });

    const seen = chooseBoard(root);

    assert.strictEqual(seen.found, 1, 'the board is found');
    assert.strictEqual(seen.reason, 'board-unreachable');
    assert.strictEqual(seen.pid, pid);
    assert.ok(!seen.url, `no URL may be handed on: ${seen.url}`);
  });
});

describe('briefboard stop against an entry it cannot trust (T-0397)', () => {
  it('dials the address in an ordinary entry — the control the refusal below is measured against', async () => {
    const root = makeProject();
    const pid = liveStranger();
    // Answered with a refusal so the command returns on the spot: a 200 would
    // send it into the wait for a process that is not a board and never exits.
    const { port, hits } = await listener((req, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('not today');
    });
    legacyEntry(root, pid, { host: '127.0.0.1', port });

    const res = await runCli(root, ['stop']);

    assert.strictEqual(res.status, BOARD_EXITS['board-unreachable'], `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /refused to stop: HTTP 503/);
    assert.deepStrictEqual(hits, [{ method: 'POST', url: '/api/shutdown' }], 'the request really was made');
  });

  it('refuses rather than dialling a host the entry chose, and says why', async () => {
    const root = makeProject();
    const pid = liveStranger();
    const { port, hits } = await listener((req, res) => res.end('ok'));
    // The exploit exactly: without the check the authority of
    // `http://nowhere.invalid@127.0.0.1:<port>` is 127.0.0.1:<port> — this
    // listener — while the entry reads as if it named nowhere.invalid. The
    // control above proves the listener would have seen it.
    legacyEntry(root, pid, { host: `nowhere.invalid@127.0.0.1`, port });

    const res = await runCli(root, ['stop']);

    assert.strictEqual(res.status, BOARD_EXITS['board-unreachable'], `${res.stdout}\n${res.stderr}`);
    assert.deepStrictEqual(hits, [], 'nothing may be dialled');
    assert.match(res.stderr, /there is no address to ask it to stop on/);
    assert.match(res.stderr, /carries an address that cannot be used/);
    assert.match(res.stderr, new RegExp(HOST_REJECTED));
    assert.match(res.stderr, /Nothing was stopped/);
    assert.ok(isProcessAlive(pid), 'and the process it would not dial is untouched');
  });

  it('stops reading an answer past its cap instead of holding whatever the peer sends', async () => {
    const root = makeProject();
    const pid = liveStranger();
    // Sixty-four times the cap, sent a chunk at a time under the socket's own
    // backpressure: a peer that keeps writing never trips the INACTIVITY timeout
    // the CLI has, which is why a deadline is not a size.
    const OFFERED = 64 * CAP_BYTES;
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    let sent = 0;
    let cutOff = false;
    const { port, hits } = await listener((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.on('close', () => {
        cutOff = true;
      });
      const pump = () => {
        while (!cutOff && sent < OFFERED) {
          sent += chunk.length;
          if (!res.write(chunk)) return void res.once('drain', pump);
        }
        if (!cutOff) res.end();
      };
      pump();
    });
    legacyEntry(root, pid, { host: '127.0.0.1', port });

    const res = await runCli(root, ['stop']);

    assert.deepStrictEqual(hits, [{ method: 'POST', url: '/api/shutdown' }]);
    // The cap, and not the 30 s timeout: a run that ended on inactivity would
    // say so instead, and would have taken the whole budget to say it.
    assert.strictEqual(res.status, BOARD_EXITS['board-unreachable'], `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, new RegExp(`went past ${CAP_BYTES} bytes`));
    assert.ok(cutOff, 'the CLI closed the connection rather than reading to the end');
    // Some slack over the cap for what the kernel had already buffered on both
    // sides; what matters is that it is nothing like what was offered.
    assert.ok(sent < OFFERED, `it stopped early: ${sent} of ${OFFERED} bytes were sent`);
    assert.ok(sent < 8 * CAP_BYTES, `and it stopped near the cap: ${sent} bytes`);
  });
});
