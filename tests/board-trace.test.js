'use strict';

// The mark a running board leaves for other processes (T-0186), and the one
// thing it must never do: lie. A board killed hard cannot remove its own file,
// so the file is only ever a claim — every reader checks the pid is alive, the
// way reconcileSession() checks a session's board.
//
// Half of this runs against a real board process, because the write happens in
// server.js's listen callback and the removal on its exit path; the unit half
// injects the liveness check, which is the only way to describe a dead pid
// without waiting for one.
//
// Run with: npm test  (or: node --test tests/board-trace.test.js)

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { fetch, waitForExit } = require('./helpers/bounded.js');
const { readJson } = require('./helpers/response.js');
const { startBoard } = require('./helpers/board.js');
const { REGISTRY_FILE, REGISTRY_VERSION, processStartTimes } = require('../server/sessions.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const {
  TRACE_SINCE,
  boardsDir,
  legacyDirFor,
  tracePathFor,
  writeBoardTrace,
  removeBoardTrace,
  readBoardTraces,
  readAllBoardTraces,
  sweepBoardTraces,
} = require('../server/trace.js');

const CLI_PATH = path.join(__dirname, '..', 'tools', 'task.mjs');
const ROOT = path.join(__dirname, '..');

const cleanups = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
  // Since T-0375 the registry is briefboard's own directory, so it is one
  // directory for the whole of this file rather than one per temporary project:
  // an entry a test leaves behind on purpose — a board killed hard, a stale
  // record written by hand — would be read by the NEXT test as one of its own.
  // Emptied after the boards are stopped, which is what the loop above does.
  //
  // Reported and not thrown (T-0410): this removal once failed EPERM with every
  // assertion in the file green, and the run said the registry was broken when
  // what had happened was that something outside node held a file in that
  // directory for a moment. The directory is removed again for real by
  // helpers/tmp.js at the end of the file, where the failure would still be one.
  removeOrReport(boardsDir());
});

function closedTask(id) {
  return [
    `## ${id} · Major · A closed task`,
    '- type: feature',
    '- status: done',
    '- created: 2026-01-01 00:00:00',
    '- closed: 2026-01-02 00:00:00',
    '- briefs: ',
    '',
    'Description.',
    '',
    '',
  ].join('\n');
}

function makeProject(tasks = []) {
  const root = tempDir('briefboard-trace-test-');
  cleanups.push(async () => removeOrReport(root));
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), '# Backlog\n\n' + tasks.join(''));
  return root;
}

async function board(root) {
  const server = await startBoard(root);
  cleanups.push(() => server.stop());
  return server;
}

function runCli(root, args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: { ...process.env, AGENTBOARD_ROOT: root },
    encoding: 'utf8',
  });
}

// A pid that certainly belonged to a process and certainly does not now — the
// state a hard-killed board leaves its trace in.
function deadPid() {
  const done = spawnSync(process.execPath, ['-e', '']);
  return done.pid;
}

// The registry as files on disk. Since T-0375 it is briefboard's own directory
// and not the project's, so the project a board serves is read out of the entry
// rather than off the path it sits at — which is the whole change, seen from a
// test: `root` selects, it no longer locates.
const traceFiles = (root) => {
  const mine = new Set(readBoardTraces(root, { selfPid: -1, isAlive: () => true }).boards.map((b) => b.pid));
  try {
    return fs
      .readdirSync(boardsDir())
      .filter((name) => mine.has(Number(/^(\d+)\.json$/.exec(name)?.[1])))
      .sort();
  } catch {
    return [];
  }
};

// Everything in the registry, whoever it belongs to: the readings that are about
// an entry no project claims need to see the file itself.
const allTraceFiles = () => {
  try {
    return fs.readdirSync(boardsDir()).filter((n) => /^\d+\.json$/.test(n)).sort();
  } catch {
    return [];
  }
};

function writeRawTrace(root, pid, data) {
  const file = tracePathFor(pid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = typeof data === 'string' ? data : { project: root, ...data };
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  return file;
}

describe('a running board leaves a trace (T-0186)', () => {
  it('writes it at listen, with the port it actually bound, and says so in the banner', async () => {
    const root = makeProject();
    const server = await board(root);

    const file = tracePathFor(server.proc.pid);
    assert.deepStrictEqual(traceFiles(root), [`${server.proc.pid}.json`]);
    const trace = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(trace.pid, server.proc.pid);
    assert.strictEqual(trace.port, server.port, 'the port in the trace is the one serving');
    assert.strictEqual(trace.project, root);
    assert.strictEqual(trace.version, require('../package.json').version);
    assert.ok(Date.parse(trace.startedAt) > 0, `startedAt must be a timestamp: ${trace.startedAt}`);
    // Waited for rather than read (T-0352). startBoard() promises the port and
    // nothing about the rest of the banner, so the line this test reads is the
    // line this test waits for; the wait IS the assertion, and it throws naming
    // the pattern if the line never comes.
    await server.waitForStdout(new RegExp(`trace: +${file.replace(/[\\^$*+?.()|[\]{}]/g, '\\$&')}`));
  });

  it('removes it when the board is asked to stop', async () => {
    const root = makeProject();
    const server = await board(root);
    assert.strictEqual(traceFiles(root).length, 1);

    const res = await fetch(`${server.baseUrl}/api/shutdown`, { method: 'POST' });
    assert.strictEqual(res.status, 200);
    await readJson(res);
    assert.strictEqual(await waitForExit(server.proc), 0);

    assert.deepStrictEqual(traceFiles(root), [], 'a board that stopped leaves nothing claiming it runs');
  });

  // The criterion the whole design turns on. A board killed hard never runs its
  // exit path, so the file stays — and nobody reading it may conclude a board is
  // there.
  it('cannot make a reader claim a board is running after it was killed hard', async () => {
    const root = makeProject([closedTask('T-0001')]);
    const server = await board(root);
    const file = tracePathFor(server.proc.pid);

    server.proc.kill('SIGKILL');
    await waitForExit(server.proc);

    assert.ok(fs.existsSync(file), 'the file outlives the process — that is the whole problem');
    const { boards } = readBoardTraces(root);
    assert.strictEqual(boards.length, 1);
    assert.strictEqual(boards[0].pid, server.proc.pid);
    assert.strictEqual(boards[0].alive, false, 'the pid is dead, so the trace proves nothing');

    const archived = runCli(root, ['archive']);
    assert.strictEqual(archived.status, 0, archived.stderr);
    assert.match(archived.stderr, /no board is running for this project/);
    assert.doesNotMatch(archived.stderr, /WARNING: a board is running/);
  });

  it('is what `archive` names when a board really is up', async () => {
    const root = makeProject([closedTask('T-0001')]);
    const server = await board(root);

    const archived = runCli(root, ['archive']);

    assert.strictEqual(archived.status, 0, archived.stderr);
    assert.match(
      archived.stderr,
      new RegExp(`WARNING: a board is running for this project: pid ${server.proc.pid} on [^\\s]+:${server.port}`)
    );
    assert.match(archived.stderr, /briefboard \d+\.\d+\.\d+/, 'and which version it was started from');
    assert.doesNotMatch(archived.stderr, /no board is running/);
  });

  // Two boards on one project is why the trace is a file per pid: a single file
  // would let the second to start erase the first from the record.
  it('is one file per board, and a starting board sweeps only the dead ones', async () => {
    const root = makeProject();
    const first = await board(root);
    const gone = deadPid();
    const stale = writeRawTrace(root, gone, { trace: 1, pid: gone, port: 4571 });

    const second = await board(root);

    assert.strictEqual(fs.existsSync(stale), false, 'the dead board\'s file is swept');
    assert.deepStrictEqual(
      traceFiles(root).sort(),
      [`${first.proc.pid}.json`, `${second.proc.pid}.json`].sort(),
      'and both live boards are still on the record'
    );
  });
});

// T-0196: the trace existed for a year of commits and exactly one reader — the
// warning `archive` prints. This is the reader a human has: "where is my board",
// asked when the tab is lost or there are several, and unanswerable otherwise
// because PORT=auto makes the port unguessable.
describe('`board` says where the board is (T-0196)', () => {
  const strays = [];

  afterEach(() => {
    for (const child of strays.splice(0)) child.kill();
  });

  // A process that is alive and is not a board: what a session record pointing
  // at a pre-trace board looks like from outside.
  function liveStranger() {
    const child = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], {
      stdio: 'ignore',
    });
    strays.push(child);
    return child.pid;
  }

  function writeRegistry(root, sessions) {
    const dir = path.join(root, '.briefboard', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, REGISTRY_FILE),
      JSON.stringify({ version: REGISTRY_VERSION, sessions })
    );
  }

  const boardLine = (text) => (text.split(/\r?\n/).find((l) => /a board is running/.test(l)) || '');

  it('names the pid, the address it bound, the version and the file it read', async () => {
    const root = makeProject();
    const server = await board(root);

    const res = runCli(root, ['board']);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(
      res.stdout,
      new RegExp(`a board is running for this project: pid ${server.proc.pid} on [^\\s]+:${server.port}`)
    );
    assert.match(res.stdout, /briefboard \d+\.\d+\.\d+/);
    assert.match(res.stdout, /started \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    assert.ok(
      res.stdout.includes(`${server.proc.pid}.json`),
      `the file the answer came from is part of the answer: ${res.stdout}`
    );
  });

  // The criterion the brief put first: one reading, not two. Two implementations
  // of one liveness check drift apart silently (T-0171), so the proof is that
  // both places print the very same sentence about the very same board.
  it('says exactly what the archive warning says, because it is the same reading', async () => {
    const root = makeProject([closedTask('T-0001')]);
    await board(root);

    const asked = runCli(root, ['board']);
    const archived = runCli(root, ['archive']);

    assert.strictEqual(archived.status, 0, archived.stderr);
    assert.strictEqual(
      boardLine(asked.stdout),
      boardLine(archived.stderr).replace(/^WARNING: /, '')
    );
  });

  it('does not present a board that was killed hard as running', async () => {
    const root = makeProject();
    const server = await board(root);
    server.proc.kill('SIGKILL');
    await waitForExit(server.proc);

    // The precondition IS the point: the file is there, so a reader that judged
    // by its presence would announce a board that is gone.
    assert.ok(fs.existsSync(tracePathFor(server.proc.pid)), 'the file the kill left behind');

    const res = runCli(root, ['board']);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /no board is running for this project/);
    assert.doesNotMatch(res.stdout, new RegExp(`pid ${server.proc.pid}\\b`));
    // And having judged it dead, it clears it out (T-0326): a trace left lying
    // about is what lets a pid the OS later hands to a stranger be announced.
    assert.ok(
      !fs.existsSync(tracePathFor(server.proc.pid)),
      'the entry it judged dead is the entry it removes'
    );
  });

  // "Ours" is defined by the directory the trace is filed in, and the command
  // says so rather than leaving it to be inferred.
  it('lists the boards of this project only, and says what makes a board this project\'s', async () => {
    const mine = makeProject();
    const other = makeProject();
    const server = await board(other);

    const res = runCli(mine, ['board']);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, new RegExp(`pid ${server.proc.pid}\\b`));
    assert.match(res.stdout, /no board is running for this project/);
    assert.ok(res.stdout.includes(mine), 'the project the answer is about is named');
    assert.match(res.stdout, /records the project it serves in its entry/);
  });

  // Finding nothing is an answer, and a command that printed nothing would be
  // indistinguishable from one that failed to look — including about the one
  // board neither witness can see.
  it('explains an empty answer instead of printing nothing, and exits 0', () => {
    const res = runCli(makeProject(), ['board']);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(
      res.stdout.includes(`no live entry in ${boardsDir()}`),
      `the registry it looked in is named, and it is briefboard's own rather than the project's: ${res.stdout}`
    );
    assert.match(res.stdout, new RegExp(`older than briefboard ${TRACE_SINCE.replace(/\./g, '\\.')}`));
    assert.strictEqual(res.stderr, '');
  });

  // The second witness, for the board that left no trace at all: a session it
  // started is still running, which proves the process without giving an address.
  it('reports a board seen only through a session it started, and says the address is unknown', () => {
    const root = makeProject();
    const pid = liveStranger();
    writeRegistry(root, [
      {
        id: 'T-0011',
        kind: 'worker',
        pid: 4242,
        board: pid,
        startedAt: '2026-01-01T00:00:00.000Z',
        logPath: path.join(root, '.briefboard', 'sessions', 'T-0011.log'),
        status: 'running',
        exitCode: null,
        signal: null,
        endedAt: null,
      },
    ]);

    const res = runCli(root, ['board']);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`a board is running for this project: pid ${pid}, address unknown`));
    assert.match(res.stdout, /registry\.json has a session it started still running/);
    assert.doesNotMatch(res.stdout, /no board is running/);
  });
});

describe('reading a trace: the file is never the proof (T-0186)', () => {
  const alwaysAlive = { isAlive: () => true, selfPid: -1 };

  it('reports a trace whose process is alive', () => {
    const root = makeProject();
    writeBoardTrace(root, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: 4242 });

    const { boards } = readBoardTraces(root, alwaysAlive);
    assert.strictEqual(boards.length, 1);
    assert.deepStrictEqual(
      { pid: boards[0].pid, port: boards[0].port, host: boards[0].host, alive: boards[0].alive },
      { pid: 4242, port: 4571, host: '127.0.0.1', alive: true }
    );
    assert.strictEqual(boards[0].version, require('../package.json').version);
  });

  it('reports one whose process is gone as not alive', () => {
    const root = makeProject();
    writeBoardTrace(root, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: 4242 });

    const { boards } = readBoardTraces(root, { isAlive: () => false, selfPid: -1 });
    assert.strictEqual(boards[0].alive, false);
  });

  // The same argument reconcileSession() makes: the reader is not a board, so a
  // trace naming the reader's pid is a pid the OS handed on.
  it('treats a trace claiming the reader\'s own pid as a reused pid', () => {
    const root = makeProject();
    writeBoardTrace(root, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: process.pid });

    const { boards } = readBoardTraces(root, { isAlive: () => true, selfPid: process.pid });
    assert.strictEqual(boards[0].alive, false);
  });

  it('does not trust a record that disagrees with the file it is in', () => {
    const root = makeProject();
    writeRawTrace(root, 4242, { trace: 1, pid: 9999, port: 4571 });

    const { boards } = readBoardTraces(root, alwaysAlive);
    assert.strictEqual(boards[0].pid, 4242, 'the pid checked is the one the file is named after');
    assert.strictEqual(boards[0].alive, false);
  });

  // An entry nothing can read names no project, so no project may claim it — the
  // one place it is still reported is the machine-wide reading (T-0375).
  it('survives an unreadable trace instead of throwing on it, and files it under no project', () => {
    const root = makeProject();
    writeRawTrace(root, 4242, '{ not json');

    const { boards } = readAllBoardTraces(alwaysAlive);
    assert.strictEqual(boards.length, 1);
    assert.strictEqual(boards[0].alive, false);
    assert.strictEqual(boards[0].port, null);
    assert.strictEqual(boards[0].project, '');
    assert.deepStrictEqual(readBoardTraces(root, alwaysAlive).boards, []);
  });

  it('ignores files that are not a pid, and a project with no directory at all', () => {
    const root = makeProject();
    writeRawTrace(root, 4242, { trace: 1, pid: 4242, port: 4571 });
    fs.writeFileSync(path.join(boardsDir(), 'notes.txt'), 'hello');
    fs.writeFileSync(path.join(boardsDir(), 'board.json'), '{}');

    assert.deepStrictEqual(readBoardTraces(root, alwaysAlive).boards.map((b) => b.pid), [4242]);
    assert.deepStrictEqual(readBoardTraces(makeProject()).boards, []);
  });

  it('removes only its own trace, and says nothing when there is none', () => {
    const root = makeProject();
    writeBoardTrace(root, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: 4242 });
    writeBoardTrace(root, { port: 4572, host: '127.0.0.1', installRoot: ROOT, pid: 4243 });

    assert.strictEqual(removeBoardTrace(root, 4242), true);
    assert.deepStrictEqual(traceFiles(root), ['4243.json']);
    assert.strictEqual(removeBoardTrace(root, 4242), true, 'removing a trace that is gone is not an error');
  });

  it('sweeps the dead and keeps the living', () => {
    const root = makeProject();
    writeBoardTrace(root, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: 4242 });
    writeBoardTrace(root, { port: 4572, host: '127.0.0.1', installRoot: ROOT, pid: 4243 });

    const removed = sweepBoardTraces(root, { selfPid: -1, isAlive: (pid) => pid === 4243 });

    assert.deepStrictEqual(removed, [4242]);
    assert.deepStrictEqual(traceFiles(root), ['4243.json']);
  });
});

// T-0404. An entry says which pid a board has; the OS re-issues pids. What it
// says now is also which PROCESS that was — the start time the table gives for
// the pid, which the board can read for itself and nobody can forge by holding
// its number afterwards. Whether a reader acts on it is T-0404's other half
// (tests/board-token.test.js); what these two hold is that the field is the
// table's own string, so that the comparison over there compares like with like.
describe('an entry names a process, not only a pid (T-0404)', () => {
  // The table through processStartTimes() — the snapshot writeBoardTrace() will
  // itself be given, kept for the life of this process.
  //
  // This used to call readProcessStartTimes() instead, to keep the fixture clear
  // of the code under test (T-0182). That reading does not survive being looked
  // at: readProcessStartTimes() is the same reader and the same parser that
  // processStartTimes() wraps, so the only thing the raw call held independent
  // was the CACHE — and what it bought instead was T-0457's hole, this file's
  // copy of it. The guard's read and the code's read were two subprocesses with
  // two outcomes: forced on 2026-08-27, a raw read printed this process's row
  // and `trace.since` then came back `''`, because processStartTimes() was told
  // no on its own read and ownProcessStartTime() writes `''` for a machine it
  // cannot see. Red, on a guard that had just declared the table readable.
  //
  // What the comparison below still proves, and it is the whole of the claim:
  // writeBoardTrace() copies that row through verbatim. A reformatted, recomputed
  // or substituted value — `startedAt` is the one that would look right — fails
  // it, because none of those happen in processStartTimes(). What it cannot
  // prove is that the parser reads the table correctly, and the raw call could
  // not prove that either, being the same parser.
  const snapshot = processStartTimes();
  const table = snapshot && snapshot.times;
  const needsTable =
    table && table.get(process.pid)
      ? false
      : 'this machine will not give up its process table, and the field is nothing but a row of it';

  it('records the start time the process table gives for this process', { skip: needsTable }, () => {
    const root = makeProject();
    const { trace } = writeBoardTrace(root, { port: 4571, host: '127.0.0.1', installRoot: ROOT });

    assert.strictEqual(
      trace.since,
      table.get(process.pid),
      'byte for byte what the table prints, because that is what a later reader compares it ' +
        'against. A reformatted or recomputed time would still look like a start time and would ' +
        'never equal one, and every live board would then read as a stranger.'
    );
    assert.notStrictEqual(
      trace.since,
      trace.startedAt,
      'and not the same token as startedAt: that one is the board\'s own clock and identifies ' +
        'the RUN, which a stranger inheriting the pid inherits along with the file'
    );
  });

  it('claims no start time for a pid this process does not hold', () => {
    const root = makeProject();

    const { trace } = writeBoardTrace(root, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: 4242 });

    assert.strictEqual(
      trace.since,
      '',
      'a board writes its own entry and no other, so the only start time it can honestly record ' +
        'is its own. An empty field reads as unknown, and unknown ends nothing.'
    );
  });
});

// T-0375. The registry used to live inside the project it described, so a
// detached board — which correctly outlives its project — outlived the only
// record that it existed. Seven of them did, for over a day, and the way back to
// them was `netstat` and a guess. The invariant these tests hold the registry to:
//
//   discovery and identity metadata for a detached resource must live at least
//   as long as the detached resource itself.
describe('the registry outlives the project it describes (T-0375)', () => {
  const alwaysAlive = { isAlive: () => true, selfPid: -1 };

  // Fails on the design this card replaced, and not by a message: with the entry
  // filed under the project, removing the directory removed the entry with it and
  // `boards` came back empty.
  it('still knows the board after the project directory has been removed', () => {
    const root = makeProject();
    writeBoardTrace(root, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: 4242 });

    fs.rmSync(root, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(root), false, 'the project really is gone — that is the premise');

    const { boards } = readBoardTraces(root, alwaysAlive);
    assert.strictEqual(boards.length, 1, 'the entry survived the directory it names');
    assert.deepStrictEqual(
      { pid: boards[0].pid, port: boards[0].port, alive: boards[0].alive },
      { pid: 4242, port: 4571, alive: true }
    );
    assert.strictEqual(boards[0].project, path.resolve(root), 'and it still points back at the project');
  });

  // The half that makes an orphan findable by somebody who does not know which
  // project to ask about — which, once the directory is gone, is everybody.
  //
  // Three projects and not two, because "removed" has two shapes and only one of
  // them is the shape it takes on Windows: a live board PINS its own working
  // directory there, so removing the project of a running board takes everything
  // inside it and leaves the directory itself standing (measured, EPERM). A check
  // that only asked whether the directory existed would call the second one
  // present and mark nothing — which is the case that actually happened.
  it('tells a board whose project is gone from one whose project is merely there', () => {
    const alive = makeProject();
    const removed = makeProject();
    const gutted = makeProject();
    writeBoardTrace(alive, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: 4242 });
    writeBoardTrace(removed, { port: 4572, host: '127.0.0.1', installRoot: ROOT, pid: 4243 });
    writeBoardTrace(gutted, { port: 4573, host: '127.0.0.1', installRoot: ROOT, pid: 4244 });
    fs.rmSync(removed, { recursive: true, force: true });
    fs.rmSync(path.join(gutted, 'doc'), { recursive: true, force: true });

    const { boards } = readAllBoardTraces(alwaysAlive);

    assert.deepStrictEqual(
      boards.map((b) => [b.pid, b.projectState]),
      [
        [4242, 'present'],
        [4243, 'missing'],
        [4244, 'not-a-project'],
      ],
      'each entry is judged by what is really at the path it names'
    );
  });

  // T-0102, asserted rather than assumed: two boards may serve one project on two
  // ports, and the record of the first must survive the second starting. One file
  // per PROJECT is what would break it; one file per pid is what does not, and
  // moving the directory did not change which of the two this is.
  it('keeps both boards of one project, and the second does not erase the first', () => {
    const root = makeProject();
    const first = writeBoardTrace(root, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: 4242 });
    const second = writeBoardTrace(root, { port: 4572, host: '127.0.0.1', installRoot: ROOT, pid: 4243 });

    assert.notStrictEqual(first.file, second.file, 'two boards, two files — the property under test');
    const { boards } = readBoardTraces(root, alwaysAlive);
    assert.deepStrictEqual(
      boards.map((b) => [b.pid, b.port]),
      [
        [4242, 4571],
        [4243, 4572],
      ],
      'the first board is still on the record with the port it bound'
    );
    // And removing one leaves the other: the second failure mode of a shared
    // file is the exit path, where one board deletes the record of both.
    assert.strictEqual(removeBoardTrace(root, 4243), true);
    assert.deepStrictEqual(readBoardTraces(root, alwaysAlive).boards.map((b) => b.pid), [4242]);
  });

  // The registry is shared now, so a board's own exit path can reach an entry
  // that is not its own. It does not: a pid is unique among live processes, but a
  // FILE is not a process, and a pid the OS has handed on is exactly where the
  // two come apart.
  it('will not let one project remove an entry filed under another', () => {
    const mine = makeProject();
    const other = makeProject();
    writeBoardTrace(other, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: 4242 });

    assert.strictEqual(removeBoardTrace(mine, 4242), false);
    assert.deepStrictEqual(readBoardTraces(other, alwaysAlive).boards.map((b) => b.pid), [4242]);
    assert.strictEqual(removeBoardTrace(other, 4242), true, 'its own project may');
  });

  // Updating briefboard while a board runs must not orphan that board on the
  // spot: it filed under its project and knows nothing of the directory this
  // version reads, so a project-scoped reading still looks there.
  it('still finds a board that filed under its project before the registry moved', () => {
    const root = makeProject();
    const file = path.join(legacyDirFor(root), '4242.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ trace: 1, pid: 4242, port: 4571, host: '127.0.0.1', project: root }));

    const { boards } = readBoardTraces(root, alwaysAlive);
    assert.deepStrictEqual(boards.map((b) => [b.pid, b.port, b.legacy]), [[4242, 4571, true]]);
    // And the machine-wide reading cannot see it, which is the limit the report
    // states out loud rather than leaving as an empty answer.
    assert.deepStrictEqual(readAllBoardTraces(alwaysAlive).boards, []);
  });

  // The rule that did not move: a file is never the proof. A pid the OS has
  // handed to a stranger must not be announced as a board just because the
  // registry now outlives everything else.
  it('never reports an entry whose process is gone, wherever it is filed', () => {
    const root = makeProject();
    const gone = deadPid();
    writeBoardTrace(root, { port: 4571, host: '127.0.0.1', installRoot: ROOT, pid: gone });
    const legacy = path.join(legacyDirFor(root), `${gone + 1}.json`);
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, JSON.stringify({ trace: 1, pid: gone + 1, port: 4572, project: root }));

    assert.deepStrictEqual(
      readBoardTraces(root, { selfPid: -1, isAlive: () => false }).boards.map((b) => b.alive),
      [false, false]
    );
    // The sweep reaches both, and the one filed under the project it was told
    // about is the one only a reader who knows that project can reach.
    const removed = sweepBoardTraces(root, { selfPid: -1, isAlive: () => false }).sort((a, b) => a - b);
    assert.deepStrictEqual(removed, [gone, gone + 1]);
    assert.deepStrictEqual(allTraceFiles(), []);
    assert.strictEqual(fs.existsSync(legacy), false);
  });
});
