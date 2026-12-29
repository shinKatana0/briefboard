'use strict';

// T-0406: the record no code may end, and the person who can.
//
// A `running` session record whose board pid is alive in somebody else's hands
// pins its task out of every dispatch: runningElsewhere() answers "running",
// stopSession() finds neither a child nor a record of its own, and
// `tools/task.mjs sessions` prints it as running, which ORCHESTRATOR.md 4 makes
// a hard bar on launching a worker. T-0386 ends such a record when the board's
// identity token DISAGREES; T-0404 made that provable wherever the process table
// can be read. What is left is the residue — no token at all, an entry from
// before the start-time field, an unreadable home, a machine with no table — all
// of which answer `unknown`, and `unknown` acts on nothing.
//
// THE RULE THIS FILE DEFENDS IS STILL T-0386'S, and `release-session` does not
// weaken it: the machine stays conservative for ever. What the command adds is a
// different AUTHOR. A person who can see that no agent is running says so once,
// explicitly, and the command refuses outright when the token AGREES — because
// releasing a live session is the catastrophe T-0385, T-0386, T-0405 and T-0411
// were each filed for.
//
// So every test here is a pair: what a person may release, and what no person
// may release by hand either. Nothing here runs an agent; the one live process
// is a `node -e` sleeper this file starts and kills, and the one "live board" is
// this test process itself, with an entry its own writer wrote.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  REGISTRY_VERSION,
  TOKEN_REASONS,
  boardTokenReport,
  createSessionRunner,
  processStartTimes,
  releaseSessionRecord,
} = require('../server/sessions.js');
const { tracePathFor, writeBoardTrace } = require('../server/trace.js');
const { runCli } = require('./helpers/task-cli.js');
const { stopProcess } = require('./helpers/bounded.js');
const { tempDir } = require('./helpers/tmp.js');

const ROOT = path.join(__dirname, '..');
// Long enough that the sleeper cannot die of old age inside a test: a pid that
// went by itself would make "the task was released" true whether the command
// did anything or not (T-0182).
const SLEEPER_LIFETIME_MS = 300000;
const HOUR = 3600000;

const runners = [];

// A real process, really alive, and demonstrably not a board: it files no
// registry entry anywhere, so a record naming it has no token to check and the
// verdict is `unknown` for ever. That is the pinned record this whole card is
// about, and every suite below needs one — hence a single sleeper for the file
// rather than one per suite.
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

function project() {
  const dir = tempDir('briefboard-release-project-');
  fs.mkdirSync(path.join(dir, 'doc'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'doc', 'backlog.md'), '# Backlog\n');
  return dir;
}

function registryFile(dir) {
  return path.join(dir, '.briefboard', 'sessions', 'registry.json');
}

function readRegistry(dir) {
  return JSON.parse(fs.readFileSync(registryFile(dir), 'utf8'));
}

function recordOf(dir, id) {
  return readRegistry(dir).sessions.find((r) => r.id === id);
}

// The registry a board leaves behind when it dies without shutting down:
// sessions still marked running, and the board pid that wrote them.
function stageRecords(dir, records, { history = [], dropped = {} } = {}) {
  const file = registryFile(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        version: REGISTRY_VERSION,
        sessions: records.map((record, i) => {
          const id = record.id || `T-000${i + 1}`;
          return {
            id,
            kind: 'worker',
            pid: 4242 + i,
            startedAt: `2026-08-26T09:0${i}:00.000Z`,
            logPath: path.join(dir, '.briefboard', 'sessions', `${id}-worker.log`),
            status: 'running',
            exitCode: null,
            signal: null,
            endedAt: null,
            ...record,
          };
        }),
        history,
        dropped,
      },
      null,
      2
    ) + '\n'
  );
  return file;
}

// One pinned record, of the live pid nobody can identify: the fixture the
// command exists for.
function stagePinned(dir, id = 'T-0001', extra = {}) {
  return stageRecords(dir, [{ id, board: sleeper.pid, ...extra }]);
}

/**
 * The entry of a board that started BEFORE any reader looked at the machine,
 * written by the board's own writer so that what the reader compares against is
 * exactly what a real board puts there. Only the moment is staged afterwards:
 * the alternative is to reboot the machine, and a reader takes its snapshot
 * after this returns — the ordering rule needs an entry whose `startedAt` is in
 * the past.
 */
function liveBoardEntry(dir) {
  const { file } = writeBoardTrace(dir, { port: 4571, host: '127.0.0.1', installRoot: ROOT });
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.startedAt = new Date(Date.now() - HOUR).toISOString();
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  return { file, startedAt: data.startedAt };
}

// A session runner over that project, standing in for the board that would have
// to dispatch the task. `listProcesses` is emptied so the leftover sweep is not
// a variable here, and the command ends the moment it starts: what is under test
// is whether a session may BEGIN, never what it does.
function runner(dir) {
  const made = createSessionRunner({
    project: dir,
    logger: { log() {}, warn() {}, error() {} },
    listProcesses: () => ({ rows: [] }),
    command: `"${process.execPath}" -e "0"`,
  });
  runners.push(made);
  return made;
}

afterEach(async () => {
  while (runners.length) await runners.pop().shutdown();
});

describe('a person releases what the code may not, end to end (T-0406)', () => {
  it('unpins the task: a dispatch refused before the release is accepted after it', async () => {
    const dir = project();
    stagePinned(dir);
    const board = runner(dir);

    // THE PIN, asserted rather than assumed. Without this the test would pass on
    // a project where nothing was pinned in the first place, and would say
    // nothing whatever about the command (T-0182).
    const refused = await board.startSession('T-0001');
    assert.equal(refused.started, false, 'the staged record must pin the task, or this test proves nothing');
    assert.equal(refused.reason, 'already-running');

    const released = runCli(dir, ['release-session', 'T-0001', '--confirm']);
    assert.equal(released.status, 0, `the release must succeed: ${released.stderr}`);

    const started = await board.startSession('T-0001');
    assert.equal(
      started.started,
      true,
      'the whole point of the command: once a person has released the record, the task can be ' +
        `dispatched. ${JSON.stringify(started)}`
    );
    await board.stopSession('T-0001');
  });

  it('leaves the released record as history, not as a hole in the file', () => {
    const dir = project();
    stagePinned(dir);

    const before = recordOf(dir, 'T-0001');
    assert.equal(before.status, 'running', 'the fixture is a pinned record');

    assert.equal(runCli(dir, ['release-session', 'T-0001', '--confirm']).status, 0);

    const after = recordOf(dir, 'T-0001');
    assert.ok(
      after,
      'the row is never deleted: the session really ran, and a file that forgot it would make ' +
        '`tools/task.mjs sessions` lie about what happened'
    );
    assert.equal(after.status, 'interrupted', 'the same end state reconcileSession() writes for a board that died');
    assert.ok(after.endedAt, 'and an endedAt, or the run has no end and is measured up to now for ever');
    assert.equal(after.exitCode, null);
    assert.equal(after.signal, null);
    assert.equal(after.logPath, before.logPath, 'nothing else about the record is rewritten');

    const listed = runCli(dir, ['sessions']);
    assert.equal(listed.status, 0);
    assert.match(
      listed.stdout,
      /T-0001\s+interrupted/,
      '`sessions` still shows the run that happened, now ended rather than gone'
    );
  });

  it('releases the record it was asked for and no other', () => {
    const dir = project();
    stageRecords(dir, [
      { id: 'T-0001', board: sleeper.pid },
      { id: 'T-0002', board: sleeper.pid },
    ]);

    assert.equal(releaseSessionRecord(dir, 'T-0001').reason, 'released');

    assert.equal(recordOf(dir, 'T-0001').status, 'interrupted');
    assert.equal(
      recordOf(dir, 'T-0002').status,
      'running',
      'a release is one record. A rewrite that cleared every pinned task at once would unpin ' +
        'tasks nobody looked at, which is the automatic clearing this command exists instead of'
    );
  });

  it('keeps the history and the eviction counts the file already carried', () => {
    const dir = project();
    const past = [
      { id: 'T-0009', kind: 'worker', startedAt: '2026-08-20T09:00:00.000Z', endedAt: '2026-08-20T09:30:00.000Z' },
    ];
    stageRecords(dir, [{ id: 'T-0001', board: sleeper.pid }], { history: past, dropped: { 'T-0009': 3 } });

    assert.equal(releaseSessionRecord(dir, 'T-0001').reason, 'released');

    const stored = readRegistry(dir);
    assert.deepEqual(stored.history, past, "the per-task sums are not this command's to drop");
    assert.deepEqual(
      stored.dropped,
      { 'T-0009': 3 },
      'nor are the eviction counts that make a partial sum honest rather than merely small'
    );
  });

  it('writes nothing at all without --confirm', () => {
    const dir = project();
    const file = stagePinned(dir);
    const before = fs.readFileSync(file, 'utf8');

    const shown = runCli(dir, ['release-session', 'T-0001']);

    assert.equal(
      shown.status,
      4,
      'a releasable record and no confirmation is a refusal, not a success: exit 0 here would ' +
        'read in a script as "the pin is gone because I cleared it" (T-0220)'
    );
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'and the registry is byte for byte what it was');
    assert.equal(
      shown.stdout,
      '',
      'a refusal says nothing on stdout — a caller reading it must not find a description of a ' +
        'record that was left exactly as it was'
    );
    assert.match(shown.stderr, /--confirm/, 'the hint names the command that would do it');
  });
});

describe('a live board is refused, whoever is asking (T-0406)', () => {
  // This process, playing the board that wrote the record — the only board this
  // file can prove is alive, because it is the one process here whose start time
  // Node can read from the machine's own table.
  //
  // Read through processStartTimes(), which is the snapshot liveBoardEntry() and
  // the in-process case at the end of this describe are themselves given, and
  // which is kept for the life of the process — so what is proved here is what
  // they will use.
  //
  // This used to loop three times over readProcessStartTimes(), and T-0457
  // measured what both halves of that were worth. The raw call is a different
  // read from the code's: on 2026-08-27 one answered 367 rows with this
  // process's own row in it and processStartTimes() answered null 0 ms later,
  // whereupon liveBoardEntry() wrote the token as `''`, the CLI read no usable
  // token at all, and all three cases went red with `released: true` — the one
  // outcome the fixture exists to forbid. And the loop could not have saved it:
  // readProcessStartTimes() latches a machine that missed its budget off for 60 s
  // (startTimesLatch.slowUntil), so attempts 2 and 3 came back null in 0 ms without
  // asking the machine anything. Measured, both, the same day.
  const needsTable = tableOrReason();

  function tableOrReason() {
    const snapshot = processStartTimes();
    if (snapshot && snapshot.times.get(process.pid)) return false;
    return (
      "needs this machine's own process table: an agreeing token is that table's answer about " +
      'this process, and it cannot be staged'
    );
  }

  // THE CHILD READS ITS OWN TABLE, and no guard in this process can speak for
  // it: the two cases below run the CLI, which asks this machine again from a
  // process of its own and can be told no again. A child that is told no finds
  // no usable token, and release-session then RELEASES the record — so the
  // assertions fail for a reason that is nothing to do with the criterion.
  //
  // There is no honest guard for that, only an honest witness: every path of
  // release-session prints `identity token: <verdict> (<reason>)`, and carries
  // `subject.tokenReason` under --json, so the child says WHICH way of not
  // knowing this was — and that is the discriminator, not the verdict.
  //
  // The verdict alone would not do, and reaching for it is how this fix would
  // have grown a hole of its own: `unknown` is also what a broken fixture
  // produces — no token, a path that is not a board entry, an entry that will
  // not parse — and retrying those three times and then skipping would file a
  // fixture bug under "the machine was busy", which is T-0182's shape wearing
  // this card's clothes. Only the reasons that are facts about the MACHINE buy
  // another attempt; everything else is judged where it stands and fails at its
  // own assertion, with a message.
  //
  // Which reasons those are was not the list the source read as though it were,
  // and T-0468 has since made it so. 'no-table' — "this machine would not give
  // up its process table" — is written for exactly this and used to be
  // UNREACHABLE: sameProcessVerdict() picked between it and 'no-snapshot' on
  // `snapshot ? ...`, and the way a machine refuses is processStartTimes()
  // returning null, which is falsy — so a refusal was reported as "no process
  // table snapshot was offered". It now picks on whether a reader was OFFERED,
  // and a refusing CLI child says 'no-table'. Measured both ways on 2026-08-27
  // by running the CLI in a child that could not read the table.
  //
  // 'no-snapshot' stays in this list all the same. Out of a CHILD it could only
  // ever have meant the machine — the CLI always hands releaseSessionRecord() a
  // snapshot function — so a child that somehow reports it is still a machine
  // that said nothing, and dropping it would narrow this list on the strength of
  // a call site rather than of a fact.
  //
  // Unlike the parent-side loop this replaces, every attempt is real work: the
  // 60 s latch that made attempts 2 and 3 free lives in ONE process, and each
  // attempt here is a new one.
  const CHILD_ATTEMPTS = 3;
  const MACHINE_SAID_NOTHING = ['no-snapshot', 'no-table', 'pid-absent'];
  const noChildTable =
    `${CHILD_ATTEMPTS} CLI children in a row got nothing out of this machine's process table ` +
    `(${MACHINE_SAID_NOTHING.join(' / ')}), so not one of them could tell an agreeing token from no token`;

  function tokenReasonOf(ran) {
    if (ran.stdout.trimStart().startsWith('{')) {
      try {
        return (JSON.parse(ran.stdout).subject || {}).tokenReason || null;
      } catch {
        return null;
      }
    }
    const said = /identity token: \S+ \(([^)]+)\)/.exec(`${ran.stdout}${ran.stderr}`);
    return said && said[1];
  }

  /**
   * The live-board fixture staged fresh and the CLI run over it, retried while
   * the child reports it could not read the table — `null` when it never could.
   */
  function releaseAttempt(extra) {
    for (let attempt = 0; attempt < CHILD_ATTEMPTS; attempt++) {
      const dir = project();
      const entry = liveBoardEntry(dir);
      const file = stageRecords(dir, [
        { id: 'T-0001', board: process.pid, boardTrace: entry.file, boardStartedAt: entry.startedAt },
      ]);
      const before = fs.readFileSync(file, 'utf8');
      const ran = runCli(dir, ['release-session', 'T-0001', '--confirm', ...extra]);
      if (!MACHINE_SAID_NOTHING.includes(tokenReasonOf(ran))) return { dir, file, before, ran };
    }
    return null;
  }

  afterEach(() => {
    // This process's own entry, in this file's BRIEFBOARD_HOME: the next test
    // writes its own, and a leftover would be read as the board's real one.
    fs.rmSync(tracePathFor(process.pid), { force: true });
  });

  it('refuses a record whose token agrees, names the board, and changes nothing', { skip: needsTable }, (t) => {
    const staged = releaseAttempt([]);
    if (!staged) return t.skip(noChildTable);
    const { file, before, ran: refused } = staged;

    assert.equal(refused.status, 3, `the token agrees, so the session is live: ${refused.stderr}`);
    assert.match(
      refused.stderr,
      new RegExp(`board pid ${process.pid}\\b`),
      'and the refusal names the board, because "it is running somewhere" is not something the ' +
        'person reading it can act on'
    );
    assert.match(refused.stderr, /AGREES/, 'it says what the token said, not merely that it said no');
    assert.equal(
      fs.readFileSync(file, 'utf8'),
      before,
      'nothing is written. Releasing a live session makes an agent invisible to the check made ' +
        'before the next dispatch, and a human command is no licence to do it by hand'
    );
  });

  it('refuses it under --json too, with the same code and the same board', { skip: needsTable }, (t) => {
    const staged = releaseAttempt(['--json']);
    if (!staged) return t.skip(noChildTable);
    const { dir, ran: refused } = staged;
    const doc = JSON.parse(refused.stdout);

    assert.equal(doc.ok, false);
    assert.equal(doc.reason, 'board-alive');
    assert.equal(doc.released, false);
    assert.equal(doc.subject.board, process.pid);
    assert.equal(doc.subject.verdict, 'agrees');
    assert.equal(doc.exit, refused.status, 'the document carries the same information as the exit code (T-0304)');
    assert.equal(recordOf(dir, 'T-0001').status, 'running', 'and --json is not a second way in');
  });

  it('would have released the very same record had the token not agreed', { skip: needsTable }, () => {
    // The pair to the two above, and the reason they prove anything: the fixture
    // differs from a releasable one ONLY in whose pid the record names. Without
    // this, a refusal caused by anything else at all — a malformed fixture, a
    // path the reader rejects — would read as the token doing its work (T-0182).
    const dir = project();
    const entry = liveBoardEntry(dir);
    stageRecords(dir, [
      { id: 'T-0001', board: process.pid, boardTrace: entry.file, boardStartedAt: entry.startedAt },
    ]);
    // `selfPid: -1` is what makes this process's pid another board's to the
    // reader: reconcileSession() discounts a record claiming the READER's own
    // pid before it looks at any token at all, and in-process this reader IS the
    // board. The CLI runs in a child, where the distinction is real.
    const asAnotherBoard = { dryRun: true, selfPid: -1 };
    assert.equal(releaseSessionRecord(dir, 'T-0001', asAnotherBoard).reason, 'board-alive');

    stageRecords(dir, [
      { id: 'T-0001', board: sleeper.pid, boardTrace: entry.file, boardStartedAt: entry.startedAt },
    ]);
    const other = releaseSessionRecord(dir, 'T-0001', asAnotherBoard);
    assert.equal(other.reason, 'would-release');
    assert.equal(
      other.subject.verdict,
      'unknown',
      "the same entry, a pid it is not filed under: no usable token, and the record is a person's to decide"
    );
  });
});

describe('the answer names what was released, and --json carries it (T-0406)', () => {
  it('names the task, the board, the token and its grounds, and the log', () => {
    const dir = project();
    stagePinned(dir);
    const record = recordOf(dir, 'T-0001');

    const shown = runCli(dir, ['release-session', 'T-0001', '--json']);
    const doc = JSON.parse(shown.stdout);

    assert.equal(doc.command, 'release-session');
    assert.equal(doc.id, 'T-0001');
    assert.equal(doc.reason, 'not-confirmed');
    assert.equal(doc.released, false);
    assert.equal(doc.exit, shown.status, 'the exit code and the document say the same thing (T-0304)');
    assert.equal(doc.registry, '.briefboard/sessions/registry.json');
    assert.equal(doc.subject.board, sleeper.pid, 'the board pid the record claims');
    assert.equal(doc.subject.logPath, record.logPath, 'and the log, which is the only evidence of what ran');
    assert.equal(doc.subject.verdict, 'unknown');
    assert.equal(doc.subject.tokenReason, 'no-token', 'WHY it could not decide, not merely that it could not');
    assert.equal(
      doc.subject.explanation,
      TOKEN_REASONS['no-token'],
      'in the words kept beside the branch that produced the code, so the two cannot drift'
    );
  });

  it('says the same things in the human answer', () => {
    const dir = project();
    stagePinned(dir);
    const record = recordOf(dir, 'T-0001');

    const released = runCli(dir, ['release-session', 'T-0001', '--confirm']);

    assert.equal(released.status, 0, released.stderr);
    for (const [what, expected] of [
      ['the task', 'T-0001'],
      ['the board pid', `board pid ${sleeper.pid}`],
      ["the token's answer", 'unknown (no-token)'],
      ['why it could not decide', TOKEN_REASONS['no-token']],
      ['the log', record.logPath],
    ]) {
      assert.ok(
        released.stdout.includes(expected),
        `the answer must name ${what} — a command that prints "cleared" and nothing else is a ` +
          `command nobody can audit. Missing ${JSON.stringify(expected)} in:\n${released.stdout}`
      );
    }
  });

  it('carries a reason for every way the token can fail to decide', () => {
    // Structural, and in both directions. A code with no sentence degrades into
    // a bare identifier at exactly the moment somebody is trying to understand
    // one, and a sentence with no code goes on being printed after its branch has
    // gone. Read out of the source rather than listed here a second time: two
    // lists that go stale together leave the guard green (T-0307's lesson).
    const source = fs.readFileSync(path.join(ROOT, 'server', 'sessions.js'), 'utf8');
    const start = source.indexOf('function boardTokenReport');
    const end = source.indexOf('const TOKEN_REASONS');
    assert.ok(start > 0 && end > start, 'the region this reads must exist, or the check is vacuous');
    const region = source.slice(start, end);

    // Every quoted string inside an unknownToken(...) call, so a branch that
    // picks its code with a ternary is scanned like any other, plus the two
    // verdicts that name a reason inline.
    const produced = new Set([
      ...[...region.matchAll(/unknownToken\(([^)]*)\)/g)].flatMap((m) =>
        [...m[1].matchAll(/'([^']+)'/g)].map((q) => q[1])
      ),
      ...[...region.matchAll(/reason: '([^']+)'/g)].map((m) => m[1]),
    ]);
    assert.ok(produced.size >= 12, `the scan must find the codes, not an empty set: ${[...produced]}`);

    assert.deepEqual(
      [...produced].filter((code) => !(code in TOKEN_REASONS)),
      [],
      'every code the token can produce has a sentence a person can act on'
    );
    assert.deepEqual(
      Object.keys(TOKEN_REASONS).filter((code) => !produced.has(code)),
      [],
      'and every sentence still describes a branch that exists'
    );
  });
});

describe('what the command will not pretend to have done (T-0406)', () => {
  it('refuses a task no record pins, and says which of the two that is', () => {
    const dir = project();
    stagePinned(dir);

    const none = runCli(dir, ['release-session', 'T-0002', '--confirm', '--json']);
    const doc = JSON.parse(none.stdout);

    assert.equal(none.status, 2, 'nothing was released, and the exit code says so');
    assert.equal(doc.reason, 'no-record');
    assert.deepEqual(doc.seen, [], 'no session of that task has ever run here');
    assert.equal(recordOf(dir, 'T-0001').status, 'running', 'and the record of the OTHER task is untouched');
  });

  it('refuses a record that has already ended, rather than ending it twice', () => {
    const dir = project();
    stageRecords(dir, [
      { id: 'T-0001', board: sleeper.pid, status: 'exited', endedAt: '2026-08-26T10:00:00.000Z', exitCode: 0 },
    ]);

    const done = releaseSessionRecord(dir, 'T-0001');

    assert.equal(done.reason, 'no-record');
    assert.deepEqual(done.seen, ['exited'], 'the answer tells "it has already ended" from "it never ran"');
    assert.equal(
      recordOf(dir, 'T-0001').status,
      'exited',
      'and a finished run is not rewritten into an interrupted one'
    );
  });

  it('refuses a record a dead board left behind: nothing is pinned by it', () => {
    const dir = project();
    // A pid that is not alive. reconcileSession() already heals such a record
    // for every reader, so it pins nothing and there is nothing here for a
    // person to decide. Acting on it would make this command a second, quieter
    // path to ending records the code already handles by itself.
    stageRecords(dir, [{ id: 'T-0001', board: 999002 }]);

    const res = releaseSessionRecord(dir, 'T-0001');

    assert.equal(res.reason, 'no-record');
    assert.deepEqual(res.seen, ['interrupted'], 'every reader already sees it as ended');
    assert.equal(
      recordOf(dir, 'T-0001').status,
      'running',
      'and the file is left alone: healing rows nobody asked about is the automatic clearing this ' +
        'command exists instead of'
    );
  });

  it('refuses a registry it cannot read, and writes nothing over it', () => {
    const dir = project();
    const file = registryFile(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ this is not json');

    const res = runCli(dir, ['release-session', 'T-0001', '--confirm']);

    assert.equal(res.status, 5, `an unreadable registry is its own answer: ${res.stderr}`);
    assert.equal(
      fs.readFileSync(file, 'utf8'),
      '{ this is not json',
      'a file this command cannot read is a file it does not overwrite'
    );
  });
});

describe('the decision and the write are one operation (T-0406)', () => {
  it('will not write while another process holds the registry lock', () => {
    const dir = project();
    const file = stagePinned(dir);
    // The lock another writer is holding, in the shape withFileLock() takes it
    // (T-0385). Fresh, so it is not stolen as stale, and removed here rather
    // than by a timer.
    const lock = file + '.lock';
    fs.writeFileSync(lock, `${process.pid} ${Date.now()}\n`);
    try {
      const res = runCli(dir, ['release-session', 'T-0001', '--confirm', '--json'], undefined, {
        BRIEFBOARD_LOCK_TIMEOUT_MS: '200',
      });
      const doc = JSON.parse(res.stdout);

      assert.equal(doc.reason, 'registry-locked', `a held lock is an answer, not a stack: ${res.stderr}`);
      assert.equal(res.status, 6);
      assert.equal(doc.released, false);
      assert.equal(
        recordOf(dir, 'T-0001').status,
        'running',
        'nothing is written unlocked. Writing anyway would overwrite whatever the lock holder is ' +
          'in the middle of, on a snapshot taken before it (T-0385)'
      );
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });

  it('releases once the lock is free again, so the refusal was the lock and nothing else', () => {
    const dir = project();
    stagePinned(dir);
    assert.equal(releaseSessionRecord(dir, 'T-0001').reason, 'released');
  });

  it('reports the same subject whether it is about to write or not', () => {
    const dir = project();
    stagePinned(dir);

    const shown = releaseSessionRecord(dir, 'T-0001', { dryRun: true });
    const done = releaseSessionRecord(dir, 'T-0001', { dryRun: false });

    assert.equal(shown.written, false);
    assert.equal(done.written, true);
    for (const field of ['id', 'board', 'logPath', 'verdict', 'tokenReason', 'explanation']) {
      assert.equal(
        done.subject[field],
        shown.subject[field],
        `what a person is shown before they confirm must be what is acted on: ${field} differed`
      );
    }
  });

  it('answers a token that cannot be read, rather than throwing at the caller', () => {
    const dir = project();
    const boards = tempDir('briefboard-release-boards-');
    fs.mkdirSync(boards, { recursive: true });
    const entry = path.join(boards, `${sleeper.pid}.json`);
    fs.writeFileSync(entry, '{ not json either');
    stagePinned(dir, 'T-0001', { boardTrace: entry, boardStartedAt: '2026-08-26T08:00:00.000Z' });

    const res = releaseSessionRecord(dir, 'T-0001', { dryRun: true });

    assert.equal(res.ok, true, 'an unreadable entry is unknown, which is exactly what a person is here to decide');
    assert.equal(res.subject.tokenReason, 'entry-unparsable');
    assert.equal(res.subject.explanation, TOKEN_REASONS['entry-unparsable']);
  });

  it('tells a person a refusing machine from a caller who offered nothing (T-0468)', () => {
    // The record is decidable in every other respect: a well-formed entry for
    // the board pid, agreeing about the run, carrying a start time. The only
    // thing missing is a table, and the two ways of not having one are what this
    // command has to keep apart — a person asked to decide what the code will
    // not decide is either being told about THEIR MACHINE or about a caller that
    // asked nothing, and only one of those is a reason to try again elsewhere.
    const dir = project();
    const boards = tempDir('briefboard-release-boards-');
    fs.mkdirSync(boards, { recursive: true });
    const entry = path.join(boards, `${sleeper.pid}.json`);
    const startedAt = new Date(Date.now() - HOUR).toISOString();
    // Its content never has to be read: both cases below stop before the
    // comparison. It only has to be the shape of a board's own entry, or the
    // report would answer about the entry instead and prove nothing (T-0182).
    fs.writeFileSync(entry, JSON.stringify({ pid: sleeper.pid, startedAt, since: 'what the table said' }));
    stagePinned(dir, 'T-0001', { boardTrace: entry, boardStartedAt: startedAt });

    // A reader was offered and this machine had nothing to give it. Nothing here
    // touches the real table: `() => null` IS what processStartTimes() answers
    // for a machine past its budget, latched off, or without the command.
    const refused = releaseSessionRecord(dir, 'T-0001', { dryRun: true, isAlive: () => true, startTimes: () => null });
    assert.equal(refused.subject.tokenReason, 'no-table');
    assert.equal(
      refused.subject.explanation,
      'this machine would not give up its process table',
      'the sentence written for exactly this, and until T-0468 shown to nobody: the branch keyed ' +
        "on the reader's RETURN VALUE, which is null here and null for the case below too"
    );

    // And a caller that offered no reader at all — an `isAlive` from before the
    // snapshot existed, or a test's. That is a fact about the caller and it goes
    // on being reported as one.
    const silent = releaseSessionRecord(dir, 'T-0001', { dryRun: true, isAlive: () => true });
    assert.equal(silent.subject.tokenReason, 'no-snapshot');
    assert.equal(silent.subject.explanation, 'no process table snapshot was offered to compare against');

    assert.equal(refused.reason, 'would-release', 'both are unknown, which is why the verdict cannot tell them apart');
    assert.equal(silent.reason, 'would-release');
  });

  it('does not confuse its own pid for a board it can identify', () => {
    const dir = project();
    stagePinned(dir);

    const res = releaseSessionRecord(dir, 'T-0001', { dryRun: true, selfPid: sleeper.pid });

    assert.equal(
      res.reason,
      'no-record',
      "a record claiming the READER's own pid as its board cannot have been written by the " +
        'reader, so reconcileSession() already ends it and nothing pins the task'
    );
  });

  it('produces the verdict the fixtures in this file rely on', () => {
    // Everything above turns on boardTokenReport() answering `unknown` with
    // `no-token` for a record that carries none. Asserted directly, so a change
    // that made it answer something else fails here rather than silently turning
    // every test in this file into a test of a different branch (T-0182).
    assert.deepEqual(boardTokenReport({ board: 999001 }, null), { verdict: 'unknown', reason: 'no-token' });
  });
});
