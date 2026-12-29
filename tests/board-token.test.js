'use strict';

// T-0386: a session record names the board that wrote it by pid, and the OS
// hands a pid on. A live process holding a dead board's pid used to keep that
// board's record `running` for ever — runningElsewhere() refused every /start,
// /rework, /resume and /answer{restart} for the task, stopSession() found
// neither child nor record, and `tools/task.mjs sessions` printed it as running,
// which ORCHESTRATOR.md 4 makes a hard bar on dispatching an agent.
//
// The fix gives the record a token for its board — the path of the board's own
// registry entry (T-0375) and the moment that entry says the board started — and
// reconcileSession() asks the entry who holds the pid now. THE RULE THESE TESTS
// EXIST FOR: it may act on a token that DISAGREES and never on one that is
// missing. A record wrongly called stale makes runningElsewhere() answer "no
// session" for a task an agent is working on, and the next dispatch puts a
// second one on the same branch — T-0385 arriving from the other side.
//
// So every test here is a pair: what the token must end, and what it must leave
// alone. Nothing here runs an agent; the one live process is a `node -e` sleeper
// this file starts and kills.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  aliveChecker,
  boardTokenReport,
  boardTokenVerdict,
  createSessionRunner,
  processStartTimes,
  readSessionRegistry,
  REGISTRY_VERSION,
  TOKEN_REASONS,
} = require('../server/sessions.js');
const { tracePathFor, writeBoardTrace } = require('../server/trace.js');
const { stopProcess } = require('./helpers/bounded.js');
const { tempDir } = require('./helpers/tmp.js');

// Long enough that the sleeper cannot die of old age inside a test: a pid that
// went by itself would make "the record survived" true whether the token was
// read or not (T-0182).
const SLEEPER_LIFETIME_MS = 300000;

const runners = [];
const ROOT = path.join(__dirname, '..');

function project() {
  const dir = tempDir('briefboard-token-project-');
  fs.mkdirSync(path.join(dir, 'doc'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'doc', 'backlog.md'), '# Backlog\n');
  return dir;
}

function registryFile(dir) {
  return path.join(dir, '.briefboard', 'sessions', 'registry.json');
}

// The registry a board leaves behind when it dies without shutting down:
// sessions still marked running, and the board pid that wrote them.
function stageRecords(dir, records) {
  const file = registryFile(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        version: REGISTRY_VERSION,
        sessions: records.map((record, i) => {
          const id = `T-000${i + 1}`;
          return {
            id,
            kind: 'briefing',
            pid: 4242 + i,
            startedAt: `2026-08-26T09:0${i}:00.000Z`,
            logPath: path.join(dir, '.briefboard', 'sessions', `${id}.log`),
            status: 'running',
            exitCode: null,
            signal: null,
            endedAt: null,
            ...record,
          };
        }),
        history: [],
        dropped: {},
      },
      null,
      2
    ) + '\n'
  );
  return file;
}

function stageRecord(dir, record) {
  return stageRecords(dir, [record]);
}

// A board's own registry entry, in the shape server/trace.js writes it.
function stageEntry(boardsDir, pid, startedAt, extra = {}) {
  fs.mkdirSync(boardsDir, { recursive: true });
  const file = path.join(boardsDir, `${pid}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      { trace: 1, pid, port: 4571, host: '127.0.0.1', project: 'C:\\somewhere', version: '0.3.0', startedAt, ...extra },
      null,
      2
    ) + '\n'
  );
  return file;
}

function statusOf(dir, options) {
  const { sessions } = readSessionRegistry(dir, options);
  assert.equal(sessions.length, 1, 'the fixture stages exactly one record');
  return sessions[0];
}

afterEach(async () => {
  while (runners.length) await runners.pop().shutdown();
});

describe('the board identity token: a pid alive in somebody else\'s hands (T-0386)', () => {
  // The board pid of every record below. Never alive by itself — `isAlive` is
  // injected, so what these tests vary is the TOKEN and nothing else. The suite
  // that follows runs the same question against a pid that is really alive.
  const BOARD = 999001;
  const STARTED = '2026-08-26T08:00:00.000Z';
  const alive = { isAlive: () => true };

  it('ends the record when the entry names a board that started at another moment', () => {
    const dir = project();
    const boards = tempDir('briefboard-token-boards-');
    const entry = stageEntry(boards, BOARD, '2026-08-26T10:30:00.000Z');
    stageRecord(dir, { board: BOARD, boardTrace: entry, boardStartedAt: STARTED });

    const record = statusOf(dir, alive);
    assert.equal(
      record.status,
      'interrupted',
      'the entry at that pid says a board that started later, so the session\'s board is gone. ' +
        'Left running, this record pins T-0001 out of every dispatch for good (T-0386).'
    );
    assert.ok(record.endedAt, 'a record ended by reconciliation carries the moment it was ended');
  });

  it('ends the record when the entry is gone from a registry that is there', () => {
    const dir = project();
    const boards = tempDir('briefboard-token-boards-');
    fs.mkdirSync(boards, { recursive: true });
    stageRecord(dir, {
      board: BOARD,
      boardTrace: path.join(boards, `${BOARD}.json`),
      boardStartedAt: STARTED,
    });

    assert.equal(
      statusOf(dir, alive).status,
      'interrupted',
      'the board removed its entry as it left, or a sweep cleared it once the pid was dead. ' +
        'Either way that board has ended and the pid is somebody else\'s now.'
    );
  });

  it('changes nothing when the whole registry directory is gone', () => {
    const dir = project();
    const boards = path.join(tempDir('briefboard-token-boards-'), 'never-created');
    stageRecord(dir, {
      board: BOARD,
      boardTrace: path.join(boards, `${BOARD}.json`),
      boardStartedAt: STARTED,
    });

    assert.equal(
      statusOf(dir, alive).status,
      'running',
      'a wiped or unmounted briefboard home says nothing about any board. Reading its absence ' +
        'as an answer would end the sessions of every live board at once — unknown is not dead.'
    );
  });

  it('changes nothing for a record written before the token existed', () => {
    const dir = project();
    stageRecord(dir, { board: BOARD });

    assert.equal(
      statusOf(dir, alive).status,
      'running',
      'no token, no verdict: such a record was written by a board that may file its entry ' +
        'somewhere this reader never looks, and a live board\'s session must not be ended on that.'
    );
  });

  it('changes nothing when the entry cannot be parsed', () => {
    const dir = project();
    const boards = tempDir('briefboard-token-boards-');
    fs.mkdirSync(boards, { recursive: true });
    const entry = path.join(boards, `${BOARD}.json`);
    fs.writeFileSync(entry, '{ this is not json');
    stageRecord(dir, { board: BOARD, boardTrace: entry, boardStartedAt: STARTED });

    assert.equal(statusOf(dir, alive).status, 'running', 'an unreadable token is not a disagreeing one');
  });

  it('changes nothing when the entry contradicts the name it is filed under', () => {
    const dir = project();
    const boards = tempDir('briefboard-token-boards-');
    const entry = stageEntry(boards, BOARD, STARTED, { pid: BOARD + 1 });
    stageRecord(dir, { board: BOARD, boardTrace: entry, boardStartedAt: STARTED });

    assert.equal(
      statusOf(dir, alive).status,
      'running',
      'an entry that disagrees with its own file name names no process, so it answers nothing ' +
        'about this pid — the same distrust judgeTrace() applies to it'
    );
  });

  it('reads no file when the path is not an entry for this board', () => {
    const dir = project();
    const boards = tempDir('briefboard-token-boards-');
    stageEntry(boards, BOARD, '2026-08-26T10:30:00.000Z');
    stageRecord(dir, {
      board: BOARD,
      // Absolute and existing, and not this board's entry: the registry file is
      // data, and a path out of it is checked before it is used (T-0388 is the
      // same lesson about logPath).
      boardTrace: path.join(boards, 'somebody-else.json'),
      boardStartedAt: STARTED,
    });

    assert.equal(statusOf(dir, alive).status, 'running', 'a path that is not `<board>.json` is no token');
  });

  it('keeps the record running when the entry agrees', () => {
    const dir = project();
    const boards = tempDir('briefboard-token-boards-');
    const entry = stageEntry(boards, BOARD, STARTED);
    stageRecord(dir, { board: BOARD, boardTrace: entry, boardStartedAt: STARTED });

    assert.equal(
      statusOf(dir, alive).status,
      'running',
      'the board that wrote this record still holds the pid. Ending it here is exactly the ' +
        'catastrophe this card must not cause: runningElsewhere() would answer "no session" for ' +
        'a task an agent is working on, and the next dispatch sends a second one at it.'
    );
  });
});

describe('a board that is really alive, and one that only holds its pid (T-0386)', () => {
  // A pid this file controls: a real process, really alive, and demonstrably not
  // a board. Everything above injected liveness to vary the token alone; here
  // liveness is the machine's own answer and the token is all that is staged.
  let sleeper;

  before(async () => {
    sleeper = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${SLEEPER_LIFETIME_MS})`], {
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      sleeper.once('spawn', resolve);
      sleeper.once('error', reject);
    });
  });

  after(async () => {
    if (sleeper) await stopProcess(sleeper);
  });

  function boardsHome() {
    return path.dirname(tracePathFor(process.pid));
  }

  // The runner's sweep must not be a variable here: an injected table with no
  // rows leaves every leftover alone, which is what these fixtures have.
  function runner(dir) {
    const made = createSessionRunner({
      project: dir,
      logger: { log() {}, warn() {}, error() {} },
      listProcesses: () => ({ rows: [] }),
    });
    runners.push(made);
    return made;
  }

  it('ends a stale record at restore, and the save does not put it back', () => {
    const dir = project();
    const boards = boardsHome();
    fs.mkdirSync(boards, { recursive: true });
    // The sleeper holds the pid; the entry filed under it says a board that
    // started at another moment. No board of this record exists any more.
    const entry = stageEntry(boards, sleeper.pid, '2026-08-26T10:30:00.000Z');
    stageRecord(dir, {
      board: sleeper.pid,
      boardTrace: entry,
      boardStartedAt: '2026-08-26T08:00:00.000Z',
    });

    runner(dir);

    const stored = JSON.parse(fs.readFileSync(registryFile(dir), 'utf8'));
    assert.equal(stored.sessions.length, 1, 'the record is ended, not deleted: it is a session that really ran');
    assert.equal(
      stored.sessions[0].status,
      'interrupted',
      'restore() ends it, and persist() must write that out. Passing another "live" board\'s ' +
        'records through untouched would write `running` straight back and the pin would survive its own cure.'
    );
  });

  it('leaves the record of a board that is really there alone', () => {
    const dir = project();
    const boards = boardsHome();
    const startedAt = '2026-08-26T08:00:00.000Z';
    const entry = stageEntry(boards, sleeper.pid, startedAt);
    stageRecord(dir, { board: sleeper.pid, boardTrace: entry, boardStartedAt: startedAt });

    const made = runner(dir);

    const stored = JSON.parse(fs.readFileSync(registryFile(dir), 'utf8'));
    assert.equal(
      stored.sessions[0].status,
      'running',
      'the entry agrees, so as far as this board can tell the other one is running that session'
    );
    assert.deepEqual(
      made.list().map((r) => r.id),
      [],
      'and a session another board is running is not adopted: this board cannot stop it and will ' +
        'never hear it end'
    );
  });

  it('gives a pid nobody can identify the benefit of the doubt', () => {
    const dir = project();
    // The sleeper is alive and files no entry anywhere, exactly like a board too
    // old to have a registry. Without a token in the record there is nothing to
    // disagree with, so nothing happens — and the task stays pinned, which is
    // what T-0406 is for.
    stageRecord(dir, { board: sleeper.pid });

    runner(dir);

    const stored = JSON.parse(fs.readFileSync(registryFile(dir), 'utf8'));
    assert.equal(stored.sessions[0].status, 'running', 'unknown is not dead');
  });
});

describe('the token a board writes into its own records (T-0386)', () => {
  it('copies the path and the moment out of its own registry entry', async () => {
    const dir = project();
    const entry = tracePathFor(process.pid);
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    const startedAt = new Date().toISOString();
    fs.writeFileSync(
      entry,
      JSON.stringify({ trace: 1, pid: process.pid, port: 4571, host: '127.0.0.1', project: dir, version: '0.3.0', startedAt }) + '\n'
    );

    const made = createSessionRunner({
      project: dir,
      logger: { log() {}, warn() {}, error() {} },
      listProcesses: () => ({ rows: [] }),
      // A session that ends by itself the moment it starts: what is under test
      // is the record it leaves in the file, not what it did.
      command: `"${process.execPath}" -e "0"`,
    });
    runners.push(made);
    const started = await made.startSession('T-0007');
    assert.ok(started.started, `the fixture session must start: ${JSON.stringify(started)}`);

    const stored = JSON.parse(fs.readFileSync(registryFile(dir), 'utf8'));
    const record = stored.sessions.find((r) => r.id === 'T-0007');
    assert.equal(record.boardTrace, entry, 'the PATH, not a path recomputed by whoever reads it: ' +
      'BRIEFBOARD_HOME may differ between the board and its reader, and a reader looking in its own ' +
      'registry would find nothing there and call a live board dead');
    assert.equal(record.boardStartedAt, startedAt, 'and the moment the entry says this board started');
    fs.rmSync(entry, { force: true });
  });

  it('writes no token at all when there is no entry to point at', async () => {
    const dir = project();
    fs.rmSync(tracePathFor(process.pid), { force: true });

    const made = createSessionRunner({
      project: dir,
      logger: { log() {}, warn() {}, error() {} },
      listProcesses: () => ({ rows: [] }),
      command: `"${process.execPath}" -e "0"`,
    });
    runners.push(made);
    assert.ok((await made.startSession('T-0008')).started);

    const stored = JSON.parse(fs.readFileSync(registryFile(dir), 'utf8'));
    const record = stored.sessions.find((r) => r.id === 'T-0008');
    assert.equal(record.boardTrace, undefined, 'no entry, no claim about one');
    assert.equal(record.boardStartedAt, undefined, 'a half-written token would be read as a disagreement');
  });
});

// T-0404, the case T-0386 named and could not close. A board's entry is written
// once and removed either by that board on its way out or by a sweep once the
// pid is dead — so a board killed hard (a reboot, `taskkill /f`) leaves one
// standing, and a stranger the OS hands the pid to inherits an entry that goes
// on agreeing about a board that is gone. After a reboot it was a coin flip on
// whether the pid had been re-issued before the next board's sweep ran.
//
// The entry therefore also records the START TIME of the process that wrote it,
// as the process table spells it, and the reader compares it with what the pid
// carries now. A pid is re-issued; a pid and a start time are not. It is the
// token survivingLeftovers() has always compared for a session's descendants —
// "the whole defence against a reused pid" — asked about the board itself.
//
// Not a heartbeat: a `seenAt` the board refreshes makes every reader judge how
// stale is too stale, and a start time is an identity rather than an age.
//
// T-0386'S RULE GOVERNS EVERY CASE HERE: only a token that DISAGREES may end
// anything. So each test that ends a record is paired with one that must not,
// and everything unprovable — no field, no table, no snapshot, a pid the table
// does not carry, an entry the snapshot is too old to have seen — is 'unknown'
// and leaves the record exactly where it was found.
describe('the process behind the pid, not only the pid (T-0404)', () => {
  // The real table of this real machine, taken through processStartTimes() —
  // the snapshot the guarded cases reach themselves, and not a second read of
  // the same machine.
  //
  // This used to call readProcessStartTimes(), and a guard that reads its own
  // table proves nothing about the code's: they are two subprocesses with two
  // outcomes. Measured 2026-08-27 (T-0457): a raw read answered 367 rows with
  // this process's own row in it, and processStartTimes() answered null 0 ms
  // later. Under that pair 'ends the record when the pid is held by a process
  // that started at another moment' left the record `running`, and 'reads it
  // once for the whole process' got `actual null` — the two failures the card
  // was filed for, both from a guard that had just said the table was readable.
  // A third, 'leaves the record alone when the process holding the pid wrote
  // the entry', went on PASSING through the same fault: its entry was written
  // with no start time at all, which reads as unknown, which leaves the record
  // running, which is what it asserts (T-0182).
  //
  // The snapshot is kept for the life of the process, so proving it here is
  // proving exactly what every case below will be judged against, and the file
  // now pays for PowerShell once instead of twice.
  //
  // `mine` is this process's own start time; `another` is a real one out of the
  // same table, in the same spelling, belonging to a different process — so the
  // pid under test provably does not carry it. Taken from the table rather than
  // invented, because an invented string would produce 'differs' just as well
  // and would prove nothing about whether this can read a real table at all.
  // (`snapshot` further down is this describe's fixture builder, not this.)
  const kept = processStartTimes();
  const table = kept && kept.times;
  const mine = (table && table.get(process.pid)) || '';
  const another = table ? [...table.values()].find((since) => since && since !== mine) || '' : '';
  const needsTable =
    mine && another
      ? false
      : "needs this machine's own process table: these cases compare a row of it against another " +
        'row of it, and neither can be staged';

  // This process, playing the board that wrote the record. `selfPid: -1` is what
  // makes its pid another board's to the reader: reconcileSession() discounts a
  // record claiming the READER's pid before it looks at any token at all, so
  // without this the fixture would pass whatever the token said (T-0182).
  const asAnotherBoard = { selfPid: -1 };
  // Strings for the cases where no real table is involved. Their content is
  // arbitrary on purpose: those tests turn on the two being different.
  const WROTE_DOWN = 'the start time the board wrote down';
  const CARRIES_NOW = 'the start time the pid carries now';
  const HOUR = 3600000;

  /**
   * The entry of a board that was running BEFORE this reader looked at the
   * machine — which is what every real instance of this card is, the pid having
   * been re-issued because the board holding it is gone, and which is the only
   * shape a kept snapshot is allowed to judge.
   *
   * Written by the board's own writer, because half of the card is that the
   * reader compares against exactly what the WRITER put there; only the moment
   * is staged afterwards, since the alternative is to reboot the machine.
   */
  function entryFromBefore(dir, since, ago = HOUR) {
    const { file } = writeBoardTrace(dir, { port: 4571, host: '127.0.0.1', installRoot: ROOT, since });
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.startedAt = new Date(Date.now() - ago).toISOString();
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
    return { file, trace: data };
  }

  function recordFor(entry) {
    return { board: process.pid, boardTrace: entry.file, boardStartedAt: entry.trace.startedAt };
  }

  // A snapshot in the shape processStartTimes() returns, for the cases that must
  // not depend on what this machine happens to be running.
  function snapshot(since, readAt = Date.now()) {
    return () => ({ times: new Map([[process.pid, since]]), readAt });
  }

  afterEach(() => {
    // This process's own entry, in this file's BRIEFBOARD_HOME: the next test
    // writes its own, and a leftover would be read as the board's real one.
    fs.rmSync(tracePathFor(process.pid), { force: true });
  });

  it('leaves the record alone when the process holding the pid wrote the entry', { skip: needsTable }, () => {
    const dir = project();
    const entry = entryFromBefore(dir, undefined); // its own start time, read from the table
    stageRecord(dir, recordFor(entry));

    assert.equal(
      statusOf(dir, asAnotherBoard).status,
      'running',
      'this process really is running and its entry really is its own, read from this machine\'s ' +
        'own table by the board\'s own writer. Ending it here is the catastrophe the whole card ' +
        'must not cause: runningElsewhere() would answer "no session" for a task an agent is ' +
        'working on, and the next dispatch would put a second one on the same branch.'
    );
  });

  it('ends the record when the pid is held by a process that started at another moment', { skip: needsTable }, () => {
    const dir = project();
    // The entry of a board that was killed before it could remove it: it agrees
    // about the run — same path, same startedAt — and names a process that
    // started when this one did not. That is what the OS handing the pid on
    // leaves behind, and what used to read as 'agrees'.
    const entry = entryFromBefore(dir, another);
    stageRecord(dir, recordFor(entry));

    const record = statusOf(dir, asAnotherBoard);
    assert.equal(
      record.status,
      'interrupted',
      'the entry agrees and the pid is alive, and neither is the board: the process holding it ' +
        'began at a moment the entry does not name. Left running, this record pins its task out ' +
        'of every dispatch for good (T-0386), and no sweep can reach it while the pid stays taken.'
    );
    assert.ok(record.endedAt, 'a record ended by reconciliation carries the moment it was ended');
  });

  it('changes nothing when the process table cannot be read', () => {
    for (const since of [WROTE_DOWN, CARRIES_NOW]) {
      const dir = project();
      stageRecord(dir, recordFor(entryFromBefore(dir, since)));

      assert.equal(
        statusOf(dir, { ...asAnotherBoard, isAlive: () => true, startTimes: () => null }).status,
        'running',
        'a machine that will not give up its table says nothing about any process on it, and ' +
          'reading that silence as a disagreement would end the sessions of every live board at ' +
          'once. Both fixtures stay running — the agreeing one and the stale one alike.'
      );
      fs.rmSync(tracePathFor(process.pid), { force: true });
    }
  });

  it('will not judge a board that started after the snapshot was taken', () => {
    const dir = project();
    // The board wrote its entry a minute ago; the snapshot is an hour old, from
    // before this board existed. Whoever held the pid an hour ago is not
    // evidence about who holds it now — and the wrong answer here is not a
    // missed cleanup but a live board's sessions ended by a stale table.
    const entry = entryFromBefore(dir, WROTE_DOWN, 60000);
    stageRecord(dir, recordFor(entry));

    assert.equal(
      statusOf(dir, {
        ...asAnotherBoard,
        isAlive: () => true,
        startTimes: snapshot(CARRIES_NOW, Date.now() - HOUR),
      }).status,
      'running',
      'the snapshot cannot have seen this board start, so it may not say the pid is somebody ' +
        'else\'s. This is what makes keeping one snapshot for the life of a process safe at all.'
    );
  });

  it('answers unknown, never differs, for everything it cannot prove', () => {
    const dir = project();
    const record = { ...recordFor(entryFromBefore(dir, WROTE_DOWN)), status: 'running' };

    assert.equal(boardTokenVerdict(record, snapshot(WROTE_DOWN)), 'agrees', 'the pid carries what the entry recorded');
    assert.equal(boardTokenVerdict(record, snapshot(CARRIES_NOW)), 'differs', 'and it does not');
    assert.equal(boardTokenVerdict(record, () => null), 'unknown', 'no process table on this machine');
    assert.equal(
      boardTokenVerdict(record, () => ({ times: new Map(), readAt: Date.now() })),
      'unknown',
      'a table that does not carry the pid: it went between the liveness check and the read'
    );
    assert.equal(boardTokenVerdict(record), 'unknown', 'a caller with no snapshot asks no subprocess of its own');
  });

  it('says WHICH way it could not know: a refusing machine is not a caller who offered nothing (T-0468)', () => {
    const dir = project();
    const record = { ...recordFor(entryFromBefore(dir, WROTE_DOWN)), status: 'running' };

    // The pair the test above could not have caught, and says why it did not:
    // both of these answer 'unknown', so a verdict-only assertion passes on the
    // bug as readily as on the fix. What separates them is the GROUNDS, and the
    // grounds are the whole of T-0406 — a person asked to decide what the code
    // will not decide is told which of the two situations they are in.
    assert.equal(
      boardTokenReport(record, () => null).reason,
      'no-table',
      'a reader was offered and the machine had nothing to give: that is a fact about THIS ' +
        'MACHINE. Until T-0468 the branch keyed on the reader\'s return value, which is null in ' +
        'both cases below, so every refusing machine was reported as the omission underneath and ' +
        "'no-table' was reachable from no caller in this repository."
    );
    assert.equal(
      boardTokenReport(record).reason,
      'no-snapshot',
      'nobody offered a reader at all: that is a fact about the CALLER, and it stays one'
    );

    // The reason a reader that answers `{}` is the machine's failure and not the
    // caller's: the offer was made. Same branch, other side of the `||`.
    assert.equal(boardTokenReport(record, () => ({ readAt: Date.now() })).reason, 'no-table');

    // Neither of those is true by accident of the fixture (T-0182): this record
    // reaches sameProcessVerdict() and is decidable there when a table is put in
    // front of it, so the two reasons above are that function's answers and not
    // an earlier short circuit.
    assert.deepEqual(boardTokenReport(record, snapshot(WROTE_DOWN)), {
      verdict: 'agrees',
      reason: 'same-process',
    });

    // And the distinction is worth making because a person is shown these
    // sentences, not these codes.
    assert.notEqual(TOKEN_REASONS['no-table'], TOKEN_REASONS['no-snapshot']);
  });

  it('answers unknown for an entry written before the field existed', () => {
    const dir = project();
    const entry = entryFromBefore(dir, ''); // a board from before T-0404 filed exactly this
    const record = { ...recordFor(entry), status: 'running' };

    assert.equal(
      boardTokenVerdict(record, snapshot(CARRIES_NOW)),
      'unknown',
      'not differs. Such an entry proves what T-0386 proved and no more, and every board already ' +
        'running when this version is installed has one — reading the missing field as a ' +
        'disagreement would end their sessions on the strength of their age.'
    );

    stageRecord(dir, recordFor(entry));
    assert.equal(
      statusOf(dir, { ...asAnotherBoard, isAlive: () => true, startTimes: snapshot(CARRIES_NOW) }).status,
      'running',
      'and the record it belongs to is left exactly as it was found'
    );
  });

  it('tells that apart from a board that asked and was refused (T-0495)', () => {
    const dir = project();
    const entry = entryFromBefore(dir, '');
    const record = { ...recordFor(entry), status: 'running' };

    assert.equal(
      boardTokenReport(record, snapshot(CARRIES_NOW)).reason,
      'no-since',
      'an entry with nothing but the empty field is one from before T-0404, and says so'
    );

    // The same empty field, now written by a board that HAS the field and was
    // refused the table when it started. Measured ten times in one full suite,
    // nine of them a read killed at its budget (T-0495); staged here because
    // waiting for a machine to choke is not a test.
    const data = JSON.parse(fs.readFileSync(entry.file, 'utf8'));
    data.sinceUnknown = 'table-timeout';
    fs.writeFileSync(entry.file, `${JSON.stringify(data, null, 2)}\n`);

    const report = boardTokenReport(record, snapshot(CARRIES_NOW));
    assert.equal(
      report.verdict,
      'unknown',
      'still not differs: a board that could not read its own start time disagrees with nothing, ' +
        'and reading its silence as a disagreement would end the sessions of a board that is running'
    );
    assert.equal(
      report.reason,
      'since-unread',
      'and the grounds changed with the entry. One field is the whole difference between an entry ' +
        'too old to carry a start time and a board running right now that could not read its own — ' +
        'and it is the second sentence a person deciding whether to release a session needs'
    );
    assert.notEqual(
      TOKEN_REASONS['since-unread'],
      TOKEN_REASONS['no-since'],
      'the codes are told apart only if the sentences are: a person is shown the sentence'
    );

    stageRecord(dir, recordFor(entry));
    assert.equal(
      statusOf(dir, { ...asAnotherBoard, isAlive: () => true, startTimes: snapshot(CARRIES_NOW) }).status,
      'running',
      'and the record it belongs to is left exactly where it was found, as for any other unknown'
    );
  });

  it('reads the process table once for the whole pass, not once per record', () => {
    const dir = project();
    const entry = entryFromBefore(dir, WROTE_DOWN);
    stageRecords(dir, [recordFor(entry), recordFor(entry), recordFor(entry)]);

    let reads = 0;
    const alive = aliveChecker(() => {
      reads++;
      return { times: new Map([[process.pid, CARRIES_NOW]]), readAt: Date.now() };
    });

    const { sessions } = readSessionRegistry(dir, { ...asAnotherBoard, isAlive: alive });

    assert.equal(
      reads,
      1,
      'one table for the list, not one per record. writeRegistry() reconciles every other live ' +
        'board\'s record on EVERY write of the session registry, and this table is a subprocess: ' +
        '~1 s idle and 3.6-4.4 s on a busy machine. Asking per record is the defect T-0359 ' +
        'measured at 1170 ms of a board answering nothing, with a query ten times cheaper.'
    );
    assert.deepEqual(
      sessions.map((r) => r.status),
      ['interrupted', 'interrupted', 'interrupted'],
      'and every record was really judged against it. A pass that read the table no times at all ' +
        'would satisfy the count above and prove nothing (reads: 0 passes an == 1 that is never reached).'
    );
  });

  it('reads it once for the whole process, and keeps the moment it was read', { skip: needsTable }, () => {
    // The guard above already called this, so `first` is a snapshot that has
    // outlived the call that made it — which is the claim, and a stronger
    // reading of it than two calls in the same statement would give. `readAt`
    // is therefore stamped at this file's load, not at this line; the ten
    // minutes below is the room that leaves (the file runs in 4.4 s idle, 27 s
    // with the machine refusing the table).
    const first = processStartTimes();
    const second = processStartTimes();

    assert.ok(first && first.times.size, 'the snapshot carries the machine it was read from');
    assert.strictEqual(
      second,
      first,
      'the same object, not an equal one: a board pays for this table once and every reconciliation ' +
        'it does afterwards is free. Re-reading per pass is what the count above forbids per record.'
    );
    assert.ok(
      first.readAt <= Date.now() && first.readAt > Date.now() - 600000,
      'and it remembers WHEN, which is the whole of what makes keeping it safe'
    );
  });
});

