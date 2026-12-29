'use strict';

// T-0388: the session registry is a file in the project tree — the board writes
// it, a clone carries it, anything that can write into `.briefboard/` can edit
// it — and `loadRegistryFile()` accepted `logPath` from it on
// `typeof === 'string'` alone. `readLogTail()` then opened whatever it named and
// `GET /api/session/T-NNNN/log` put the last 200 KB of it on the wire.
//
// The fix REFUSES THE READ AND KEEPS THE RECORD, and both halves are asserted
// here. Dropping the record instead would take a session out of the file, and a
// session missing from the file is invisible to the check made before every
// dispatch — four cards (T-0385, T-0386, T-0405, T-0411) have already been
// closed on that one outcome, so the tests below fail if the containment check
// is moved to the load.
//
// T-0415 is the same field's OTHER reader, and the last block here is about it:
// the token counter opens `logPath` at board start, with no request and no click
// behind it. One predicate answers for both readers — a second copy of the
// containment rule is the defect this project has caught three times.
//
// Nothing here runs an agent or spawns anything: the fixtures are a staged
// registry file and a runner reading it.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createSessionRunner,
  pathWithin,
  readSessionRegistry,
  REGISTRY_VERSION,
} = require('../server/sessions.js');
const { tempDir } = require('./helpers/tmp.js');

// What a served log must never contain, and what the fixture file really holds:
// an assertion that the answer lacks it is worth nothing unless the file it was
// asked for has it (T-0182).
const SECRET = 'ssh-rsa AAAA-not-yours\n';

const runners = [];

afterEach(async () => {
  while (runners.length) await runners.pop().shutdown();
});

function project() {
  const dir = tempDir('briefboard-log-path-');
  fs.mkdirSync(path.join(dir, 'doc'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'doc', 'backlog.md'), '# Backlog\n');
  fs.writeFileSync(path.join(dir, 'id_rsa'), SECRET);
  return dir;
}

function sessionsDir(dir) {
  return path.join(dir, '.briefboard', 'sessions');
}

// A finished session in the shape a previous board run leaves behind. `status`
// is not 'running' and `board` names no process, so reconcileSession() passes it
// through untouched and restore() adopts it — what these tests vary is the PATH
// and nothing else.
//
// `extra` overrides the fields of that record, and the counting tests below need
// it: a session is only counted at the moment restore() has to CHANGE its status
// (see cutShort), so a record staged as it stands here is never counted at all.
function stageRecord(dir, logPath, id = 'T-0001', extra = {}) {
  const file = path.join(sessionsDir(dir), 'registry.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        version: REGISTRY_VERSION,
        sessions: [
          {
            id,
            kind: 'briefing',
            pid: 4242,
            board: null,
            startedAt: '2026-08-26T09:00:00.000Z',
            endedAt: '2026-08-26T09:01:00.000Z',
            logPath,
            status: 'exited',
            exitCode: 0,
            signal: null,
            ...extra,
          },
        ],
        history: [],
        dropped: {},
      },
      null,
      2
    ) + '\n'
  );
  return file;
}

function runner(dir, options = {}) {
  const errors = [];
  const made = createSessionRunner({
    project: dir,
    logger: { log() {}, warn() {}, error: (message) => errors.push(String(message)) },
    // The sweep must not be a variable here: an injected table with no rows
    // leaves every leftover alone, which is what these fixtures have.
    listProcesses: () => ({ rows: [] }),
    ...options,
  });
  runners.push(made);
  made.errors = errors;
  return made;
}

// ---------- the comparison itself ----------

// A path GLUED together segment by segment, with nothing normalized — which is
// what a hand-written registry entry holds and what path.join() would quietly
// undo on the way in.
function glue(...segments) {
  return segments.join(path.sep);
}

describe('pathWithin: resolved paths, never the strings (T-0388)', () => {
  const dir = path.join(path.sep === '\\' ? 'C:\\p' : '/p', '.briefboard', 'sessions');
  const under = (...segments) => glue(dir, ...segments);

  it('a file the directory holds passes', () => {
    assert.strictEqual(pathWithin(dir, path.join(dir, 'T-0001-2026.log')), true);
    assert.strictEqual(pathWithin(dir, path.join(dir, 'nested', 'T-0001.log')), true);
  });

  it('a dot segment and a trailing separator are the same directory', () => {
    // Both fail on a raw string comparison, and both are ordinary spellings.
    assert.strictEqual(pathWithin(dir + path.sep, path.join(dir, '.', 'a.log')), true);
    assert.strictEqual(pathWithin(dir, `${dir}${path.sep}.${path.sep}a.log`), true);
  });

  it('walking out and back in is still inside', () => {
    assert.strictEqual(pathWithin(dir, under('x', '..', 'a.log')), true);
  });

  it('walking out is not, however deep it was written', () => {
    // The whole of the defect, and the reason these are written with under()
    // rather than path.join(): path.join normalizes as it builds, so a test that
    // used it would hand a resolved path to the thing whose job is resolving,
    // and would pass against a plain string comparison. JSON does not normalize
    // anything — this is the shape the registry really carries.
    assert.strictEqual(pathWithin(dir, under('..', '..', 'doc', 'backlog.md')), false);
    assert.strictEqual(pathWithin(dir, under('a', 'b', '..', '..', '..', 'id_rsa')), false);
  });

  it('a sibling whose name merely begins with the directory does not pass', () => {
    // What the separator in the test is for: without it this is a prefix match.
    assert.strictEqual(pathWithin(dir, `${dir}-elsewhere${path.sep}a.log`), false);
    assert.strictEqual(pathWithin(dir, dir + 'x.log'), false);
  });

  it('the directory itself is not a file it holds', () => {
    assert.strictEqual(pathWithin(dir, dir), false);
    assert.strictEqual(pathWithin(dir, dir + path.sep), false);
  });

  it('nothing but a non-empty string is a path', () => {
    // path.resolve('') is the working directory, so an empty string would
    // otherwise be answered about some real directory nobody named.
    for (const bad of ['', null, undefined, 7, {}, ['x']]) {
      assert.strictEqual(pathWithin(dir, bad), false, `logPath ${JSON.stringify(bad)}`);
      assert.strictEqual(pathWithin(bad, path.join(dir, 'a.log')), false, `dir ${JSON.stringify(bad)}`);
    }
  });

  it('case is judged the way the platform judges it', () => {
    // projectKey()'s rule, and this is the half that protects the LEGITIMATE
    // path: on Windows `c:\p\...` and `C:\P\...` are one directory, and a
    // case-sensitive test would refuse a board's own log for its spelling.
    const shouted = path.join(dir.toUpperCase(), 'a.log');
    assert.strictEqual(pathWithin(dir, shouted), process.platform === 'win32');
  });
});

// ---------- the read ----------

describe('readLogTail refuses the read and keeps the record (T-0388)', () => {
  it('a real session log still serves, and its session has ended', () => {
    const dir = project();
    const log = path.join(sessionsDir(dir), 'T-0001-2026-08-26.log');
    stageRecord(dir, log);
    fs.writeFileSync(log, 'briefing T-0001\ndone\n');

    const tail = runner(dir).readLogTail('T-0001');
    assert.strictEqual(tail.ok, true, 'the ordinary case is the one that must not break');
    assert.match(tail.text, /briefing T-0001/);
  });

  it('a path outside the session directory is refused, and says so as itself', () => {
    const dir = project();
    const planted = path.join(dir, 'id_rsa');
    stageRecord(dir, planted);
    const made = runner(dir);

    // The file is readable, so the refusal below is a refusal and not a
    // 'no-log' about a file that was never there.
    assert.strictEqual(fs.readFileSync(planted, 'utf8'), SECRET);

    // Pinned exactly, because 'no-log' is the answer this must not be: a reader
    // that gets that one reads a refusal as an empty session.
    assert.deepStrictEqual(made.readLogTail('T-0001'), { ok: false, reason: 'foreign-log' });
    assert.ok(
      made.errors.some((line) => line.includes(planted) && line.includes('T-0001')),
      `the refusal is reported once, naming the path: ${JSON.stringify(made.errors)}`
    );
  });

  it('and the record is still a session, in memory and in the file', () => {
    const dir = project();
    const planted = path.join(dir, 'id_rsa');
    const file = stageRecord(dir, planted);
    const made = runner(dir);
    assert.deepStrictEqual(made.readLogTail('T-0001'), { ok: false, reason: 'foreign-log' });

    // This is the half a containment check at the LOAD would break: the session
    // would be gone from both, and gone from runningElsewhere() with them.
    assert.deepStrictEqual(
      made.list().map((r) => r.id),
      ['T-0001'],
      'the board still knows a session ran on this task'
    );
    assert.strictEqual(made.get('T-0001').status, 'exited');
    assert.strictEqual(readSessionRegistry(dir).sessions.length, 1, 'and so does anyone reading the file');
    // Not repaired either: the record is left saying exactly what it said. What
    // it names is a fact about that session, and the board's answer to a path it
    // will not read is to refuse the read, not to edit the bookkeeping.
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')).sessions;
    assert.deepStrictEqual(stored.map((r) => r.logPath), [planted]);
  });

  it('a traversal out of the session directory is refused too', () => {
    const dir = project();
    stageRecord(dir, glue(sessionsDir(dir), '..', '..', 'doc', 'backlog.md'));
    assert.deepStrictEqual(runner(dir).readLogTail('T-0001'), { ok: false, reason: 'foreign-log' });
  });

  it('so is a directory whose name merely begins with the log directory', () => {
    const dir = project();
    const elsewhere = sessionsDir(dir) + '-elsewhere';
    fs.mkdirSync(elsewhere, { recursive: true });
    const planted = path.join(elsewhere, 'T-0001.log');
    fs.writeFileSync(planted, SECRET);
    stageRecord(dir, planted);

    assert.deepStrictEqual(runner(dir).readLogTail('T-0001'), { ok: false, reason: 'foreign-log' });
  });

  it('a log whose path differs only in case still serves on Windows', { skip: process.platform !== 'win32' }, () => {
    const dir = project();
    const log = path.join(sessionsDir(dir), 'T-0001-2026-08-26.log');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, 'briefing T-0001\n');
    // The same file, spelled the way another tool on this machine might hand it
    // over. Refusing it would be the check costing a real log.
    stageRecord(dir, log.toUpperCase());

    const tail = runner(dir).readLogTail('T-0001');
    assert.strictEqual(tail.ok, true, 'one directory, two spellings');
    assert.match(tail.text, /briefing T-0001/);
  });

  it('a log that is genuinely missing is still "no log", not a refusal', () => {
    const dir = project();
    stageRecord(dir, path.join(sessionsDir(dir), 'T-0001-gone.log'));
    assert.deepStrictEqual(runner(dir).readLogTail('T-0001'), { ok: false, reason: 'no-log' });
  });
});

// ---------- the count (T-0415) ----------

// The other reader of the same field, and the one nobody has to ask: the token
// counter opens `logPath` at BOARD START, over the registry as it was found.
// What leaves is a number rather than the bytes — the count of the user's own
// expression — but the file is opened all the same, and the number is an oracle
// over it.
describe('the token count refuses the same paths (T-0415)', () => {
  // A declaration is what turns the counter on at all: with none, tokensOf()
  // returns before anything is opened, which is why this card is Major and not
  // Blocker — and why every fixture here has to make it.
  const DECLARED = { tokensPattern: 'tokens: (\\d+)', tokensMode: 'sum' };
  const PLANTED = 'tokens: 999999\n';

  // The one moment restore() counts a session: it has to CHANGE the record's
  // status. A record left `running` by a board whose pid nobody holds is
  // declared interrupted, and counted on the way. Staged `exited` — the shape
  // the readLogTail tests above use — it is adopted untouched and never counted,
  // so a fixture that forgot this would pass without opening anything.
  const cutShort = { status: 'running', board: null, endedAt: null, exitCode: null, signal: null };

  it('a session log the board itself wrote is counted at start', () => {
    const dir = project();
    const log = path.join(sessionsDir(dir), 'T-0001-2026-08-26.log');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, PLANTED);
    stageRecord(dir, log, 'T-0001', cutShort);

    const made = runner(dir, DECLARED);
    // The ordinary case, and the proof that the fixture below could have been
    // read: these are the same bytes, and inside the session directory they give
    // the number (T-0182). A zero there is a refusal, not an expression that
    // never matched.
    assert.strictEqual(made.get('T-0001').tokens, 999999);
    assert.deepStrictEqual(made.errors, []);
  });

  it('a planted path is not scanned, and the number in it never appears', () => {
    const dir = project();
    const planted = path.join(dir, 'usage.txt');
    fs.writeFileSync(planted, PLANTED);
    stageRecord(dir, planted, 'T-0001', cutShort);

    const made = runner(dir, DECLARED);
    // Readable, and holding exactly what the declared expression looks for: the
    // board could have counted it, and did not.
    assert.strictEqual(fs.readFileSync(planted, 'utf8'), PLANTED);
    assert.strictEqual(made.get('T-0001').tokens, 0, 'the count is the board’s zero, never the file’s number');
    // Zero, and NOT a lower bound: `tokensPartial` says a log was too large to
    // be read whole, which is a different thing from one that was not read.
    assert.strictEqual('tokensPartial' in made.get('T-0001'), false);
    assert.ok(
      made.errors.some((line) => line.includes(planted) && line.includes('T-0001')),
      `the refusal is reported once, naming the session and the path: ${JSON.stringify(made.errors)}`
    );
  });

  it('and the board starts: the record is still a session, and the file still names it', () => {
    const dir = project();
    const planted = path.join(dir, 'id_rsa');
    const file = stageRecord(dir, planted, 'T-0001', cutShort);

    const made = runner(dir, DECLARED);
    // T-0388's rule, unchanged here: a session dropped over its path is a
    // session invisible to the check made before every dispatch.
    assert.deepStrictEqual(made.list().map((r) => r.id), ['T-0001']);
    assert.strictEqual(made.get('T-0001').status, 'interrupted', 'and it was reconciled as usual');
    assert.strictEqual(readSessionRegistry(dir).sessions.length, 1, 'and so does anyone reading the file');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')).sessions;
    assert.deepStrictEqual(stored.map((r) => r.logPath), [planted], 'the bookkeeping is not edited either');
  });

  it('a traversal out of the session directory is refused too', () => {
    const dir = project();
    // The spelling a hand-written registry really carries: nothing normalized,
    // so a check comparing the strings would pass it (T-0388).
    stageRecord(dir, glue(sessionsDir(dir), '..', '..', 'id_rsa'), 'T-0001', cutShort);
    assert.strictEqual(runner(dir, DECLARED).get('T-0001').tokens, 0);
  });

  it('with nothing declared the planted path is not opened and nothing is said about it', () => {
    const dir = project();
    const planted = path.join(dir, 'usage.txt');
    fs.writeFileSync(planted, PLANTED);
    stageRecord(dir, planted, 'T-0001', cutShort);

    // No BRIEFBOARD_TOKENS_RE is the common case, and the counter never reaches
    // the file in it. A refusal logged here would be a warning about a danger
    // that is not running — noise on every start of every board that counts
    // nothing.
    const made = runner(dir);
    // No number was written at all — not even the zero: the record says nothing
    // about tokens, which is what every board with no declaration says.
    assert.strictEqual('tokens' in made.get('T-0001'), false);
    assert.deepStrictEqual(made.errors, []);
  });
});
