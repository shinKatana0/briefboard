'use strict';

// The four prints T-0432 left behind, and the one sanitiser they now share
// (T-0436).
//
// Two files in a project are written by something other than the person reading
// the output: `<project>/.briefboard/boards/<pid>.json`, the registry a
// briefboard from before T-0375 filed in, and `.briefboard/installed.json`,
// the install manifest. Both are inside the repository, so any repository can
// ship one, and their text reaches a terminal through `briefboard status`,
// `node tools/task.mjs board`, the archive warning, a dispatch refusal and
// `briefboard --version`.
//
// termSafe() used to live in tools/task.mjs, where nothing could require it.
// The assertions below are therefore of two kinds: that each of those prints is
// covered, and that the rule doing the covering exists exactly once.
//
// Every hostile value here is written with the byte in it rather than described,
// and every expectation is spelled out rather than produced by the function
// under test — an expectation built by calling termSafe() would hold for any
// rule at all (T-0182).
//
// Run with: npm test  (or: node --test tests/term-safe.test.js)

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { stopProcess } = require('./helpers/bounded.js');
const { tempDir } = require('./helpers/tmp.js');
// Required for its pacing hook as much as for runCli: this file drives two CLIs
// with spawnSync, and a stretch of those prints nothing until it ends
// (CONTRIBUTING.md, T-0311).
const { runCli } = require('./helpers/task-cli.js');
const { HOST_REJECTED, legacyDirFor, readBoardTraces } = require('../server/trace.js');
const { boardOrigin, describeBoard, subjectOf } = require('../server/boardstatus.js');

const REPO = path.join(__dirname, '..');
const BIN_PATH = path.join(REPO, 'bin', 'briefboard-init.mjs');

// The bytes, by their codes rather than by an escape this file would then have
// to be trusted to have written correctly. ESC opens a control sequence, CR
// redraws the row already printed, and U+009B is a CSI introducer with no ESC
// in front of it.
const ESC = String.fromCharCode(0x1b);
const CR = String.fromCharCode(0x0d);
const CSI = String.fromCharCode(0x9b);
// A lone backslash, for writing the escaped form `\x1b` out in full.
const BS = String.fromCharCode(0x5c);

// Everything a terminal acts on rather than shows, minus the newline that ends
// a row. A predicate and not a regexp so the range is readable without escapes.
function active(text) {
  for (const ch of String(text)) {
    const code = ch.codePointAt(0);
    if (code === 0x0a) continue;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

const shown = (text) => JSON.stringify(text);

function makeProject() {
  // realpath: on macOS os.tmpdir() is a symlink, and a reading that matched on
  // the resolved path would not match the one handed to it.
  const root = fs.realpathSync(tempDir('briefboard-termsafe-'));
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), '# Backlog\n');
  return root;
}

// An entry in the one registry directory a repository can ship: the pre-move
// one, inside the project.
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
      startedAt: '2026-01-02T03:04:05.000Z',
      ...extra,
    })
  );
  return file;
}

// What the fixture really carries, read back off the disk: an assertion about
// escaping proves nothing if the value it started from had no byte in it.
function storedEntry(root, pid) {
  return JSON.parse(fs.readFileSync(path.join(legacyDirFor(root), `${pid}.json`), 'utf8'));
}

// The board as every reader sees it. Liveness is injected: these assertions are
// about what an entry PRINTS as, and spawning a process to prove a pid is alive
// would be paying for something else.
function onlyBoard(root) {
  const { boards } = readBoardTraces(root, { selfPid: -1, isAlive: () => true });
  assert.strictEqual(boards.length, 1, `exactly one entry: ${shown(boards)}`);
  return boards[0];
}

// ---------- one definition of the rule ----------

describe('the sanitiser exists once, where all three callers can reach it (T-0436)', () => {
  const SOURCE_DIRS = ['server', 'tools', 'bin'];

  // The three surfaces that print to a terminal. `ui/` is deliberately not read:
  // a browser is not a terminal and T-0387 escaped it under a different rule.
  function sourceFiles() {
    const found = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(path.join(REPO, dir)).sort()) {
        const rel = `${dir}/${name}`;
        if (fs.statSync(path.join(REPO, rel)).isDirectory()) walk(rel);
        else if (/\.(js|mjs|cjs)$/.test(name)) found.push(rel);
      }
    };
    for (const dir of SOURCE_DIRS) walk(dir);
    return found;
  }

  const filesContaining = (needle) =>
    sourceFiles().filter((rel) => fs.readFileSync(path.join(REPO, rel), 'utf8').includes(needle));

  // A second copy would have to re-spell the range it replaces AND the escape it
  // writes; both are asserted, so neither half of a copy passes on its own. The
  // shape of the mistake rather than a list of allowed files (T-0189).
  const MARKERS = [
    ['the C0 range it replaces', `${BS}u0000-${BS}u001f`],
    ['the C1 range it replaces', `${BS}u007f-${BS}u009f`],
    ['the escape it writes', `'${BS}${BS}x' +`],
  ];

  for (const [what, marker] of MARKERS) {
    it(`spells ${what} in exactly one source file`, () => {
      assert.deepStrictEqual(filesContaining(marker), ['server/trace.js'], shown(marker));
    });
  }

  // The other half: one definition is worth nothing if a caller quietly stopped
  // using it. Nothing here asserts HOW each one reaches the module — the scan
  // above is what makes the name it calls the shared function and not a copy.
  for (const rel of ['server/boardstatus.js', 'tools/task.mjs', 'bin/briefboard-init.mjs']) {
    it(`${rel} still calls the one function`, () => {
      const text = fs.readFileSync(path.join(REPO, rel), 'utf8');
      assert.ok(text.includes('termSafe'), `${rel} no longer mentions termSafe`);
    });
  }

  // bin/briefboard-init.mjs reaches server/ through accessors on purpose, so
  // `init`, `update` and `--version` load the board's runtime graph only when
  // something in them needs it. Two shapes say that, and nothing else does: the
  // require sits inside a body (indented), or it is the body of an arrow. A
  // `const { termSafe } = require(...)` at the top of the file is neither, and
  // is the eager require this entry point did not have (T-0436).
  it('bin/briefboard-init.mjs requires no server module at load', () => {
    const lines = fs.readFileSync(path.join(REPO, 'bin', 'briefboard-init.mjs'), 'utf8').split(/\r?\n/);
    const loads = lines.filter((line) => line.includes("require(path.join(PKG_ROOT, 'server'"));
    assert.ok(loads.length >= 1, 'the file no longer reaches server/ at all');
    for (const line of loads) {
      assert.ok(/^\s/.test(line) || line.includes('=>'), `this require runs at load: ${shown(line)}`);
    }
  });
});

// ---------- describeBoard(): the one sentence three commands print ----------

describe('a board entry on its way to a terminal (T-0436)', () => {
  it('escapes a version planted in the entry', () => {
    const root = makeProject();
    // A version that erases the row it was printed on and writes a second board
    // into the listing.
    const version = `0.7.1${ESC}[2K${CR}a board is running for this project: pid 1`;
    legacyEntry(root, 4242, { version });
    assert.strictEqual(storedEntry(root, 4242).version.charCodeAt(5), 0x1b);

    const line = describeBoard(onlyBoard(root));

    assert.ok(!active(line), `nothing a terminal acts on may reach it: ${shown(line)}`);
    assert.ok(line.includes(`briefboard 0.7.1${BS}x1b[2K${BS}x0da board is running`), shown(line));
  });

  it('escapes a startedAt the entry records as something other than a date', () => {
    const root = makeProject();
    // Not a date, so describeBoard prints the field itself rather than a stamp —
    // the one branch in that sentence where the raw string is what is shown.
    const startedAt = `whenever${CSI}31m`;
    legacyEntry(root, 4242, { startedAt });
    assert.strictEqual(storedEntry(root, 4242).startedAt.charCodeAt(8), 0x9b);

    const line = describeBoard(onlyBoard(root));

    assert.ok(!active(line), shown(line));
    assert.ok(line.includes(`started whenever${BS}x9b31m`), shown(line));
  });

  it('escapes the project a machine-wide listing names the board by', () => {
    const root = makeProject();
    // What `briefboard status --all-projects` puts where "this project" goes.
    const project = `C:${BS}gone${ESC}[2K${CR}pid 1 is not running`;
    legacyEntry(root, 4242, { project });
    assert.strictEqual(storedEntry(root, 4242).project.charCodeAt(7), 0x1b);
    const board = onlyBoard(root);
    assert.strictEqual(board.project, project, 'the entry is read, never repaired');

    const line = describeBoard(board, { subject: subjectOf(board) });

    assert.ok(!active(line), shown(line));
    assert.ok(line.includes(`for C:${BS}gone${BS}x1b[2K${BS}x0dpid 1 is not running:`), shown(line));
  });

  it('leaves an ordinary version, stamp and project path exactly as they are', () => {
    const root = makeProject();
    // The three shapes the easy version of this fix eats: a version with dots
    // and a pre-release suffix, a real timestamp, and a Windows path with a
    // drive letter, spaces and a name that is not ASCII.
    const project = `C:${BS}Users${BS}Пётр${BS}My Projects${BS}日本語`;
    legacyEntry(root, 4242, { version: '0.7.1-rc.2', project, startedAt: '2026-01-02T03:04:05.000Z' });
    const board = onlyBoard(root);

    const line = describeBoard(board, { subject: subjectOf(board) });

    assert.ok(line.includes('briefboard 0.7.1-rc.2'), shown(line));
    assert.ok(line.includes(project), `byte for byte: ${shown(line)}`);
    assert.ok(!line.includes(`${BS}x`), `nothing ordinary is escaped: ${shown(line)}`);
    // The stamp is local time, so its digits are the machine's; what this
    // asserts is that the field was parsed rather than printed.
    assert.ok(!line.includes('2026-01-02T03:04:05.000Z'), shown(line));
  });

  // The overlap the brief asked to be stated rather than assumed: `host` is the
  // one field of an entry that is judged on the way IN (T-0397), so it is not
  // wrapped on the way out. What that leaves is asserted here rather than
  // claimed — a host with a byte in it never reaches the sentence at all.
  it('never prints a host judgeHost() refused, and escapes nothing in one it allowed', () => {
    const root = makeProject();
    const host = `evil.example${ESC}[2K`;
    legacyEntry(root, 4242, { host });
    assert.strictEqual(storedEntry(root, 4242).host.charCodeAt(12), 0x1b);

    const board = onlyBoard(root);
    assert.strictEqual(board.hostError, HOST_REJECTED);
    assert.strictEqual(board.host, '', 'a refused host is kept nowhere');
    assert.strictEqual(boardOrigin(board), null, 'and no URL is built from it');

    const line = describeBoard(board);
    assert.ok(!active(line), shown(line));
    assert.ok(!line.includes('evil.example'), `the refused value is not printed at all: ${shown(line)}`);
    assert.ok(line.includes(HOST_REJECTED), shown(line));

    // And the ordinary case, so a guard that refused every host could not pass
    // the assertions above.
    const plain = makeProject();
    legacyEntry(plain, 4243, { host: 'board-1.example.com' });
    const good = describeBoard(onlyBoard(plain));
    assert.ok(good.includes('on board-1.example.com:4571'), shown(good));
    assert.ok(!good.includes(`${BS}x`), shown(good));
  });
});

// ---------- the dispatch refusal in tools/task.mjs ----------

describe('the ambiguous-board refusal lists boards it cannot be fooled by (T-0436)', () => {
  // A pid that is certainly alive and certainly not a board: this refusal is
  // reached through the real liveness check, so nothing can be injected.
  function liveStranger(t) {
    const child = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], { stdio: 'ignore' });
    t.after(() => stopProcess(child));
    return child.pid;
  }

  it('prints two boards with nothing a terminal acts on, and the good host unchanged', (t) => {
    const root = makeProject();
    const plain = liveStranger(t);
    const hostile = liveStranger(t);
    legacyEntry(root, plain, { host: '127.0.0.1' });
    legacyEntry(root, hostile, { host: `evil.example${ESC}[2K${CR}pid 1 on 10.0.0.1:80` });
    assert.strictEqual(storedEntry(root, hostile).host.charCodeAt(12), 0x1b);

    const res = runCli(root, ['start', 'T-0001']);

    assert.strictEqual(res.status, 4, `ambiguous-board is exit 4: ${res.stderr}`);
    assert.ok(res.stderr.includes('2 boards are running for this project'), shown(res.stderr));
    assert.ok(!active(res.stderr), `nothing a terminal acts on: ${shown(res.stderr)}`);
    // Covered by judgeHost() rather than by termSafe(), which is why the value
    // is absent instead of escaped.
    assert.ok(!res.stderr.includes('evil.example'), shown(res.stderr));
    // And the rule cost the ordinary entry nothing.
    assert.ok(res.stderr.includes(`pid ${plain} on 127.0.0.1:4571`), shown(res.stderr));
  });
});

// ---------- briefboard --version ----------

describe('the install manifest on its way to a terminal (T-0436)', () => {
  function writeManifest(root, text) {
    const file = path.join(root, '.briefboard', 'installed.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }

  const runVersion = (root) =>
    spawnSync(process.execPath, [BIN_PATH, '--version'], { cwd: root, encoding: 'utf8' });

  it('escapes the version the manifest records', () => {
    const root = makeProject();
    const version = `0.4.2${ESC}[2K${CR}this project's copy: 0.7.1`;
    writeManifest(root, JSON.stringify({ version, files: {} }));

    const res = runVersion(root);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(!active(res.stdout), `nothing a terminal acts on: ${shown(res.stdout)}`);
    assert.ok(
      res.stdout.includes(`this project's copy: 0.4.2${BS}x1b[2K${BS}x0dthis project's copy: 0.7.1`),
      shown(res.stdout)
    );
  });

  it('escapes a parse error that quotes the manifest back', () => {
    const root = makeProject();
    // Not a `version` field at all: node quotes the input it choked on, so a
    // manifest that is not JSON reaches the terminal through the error message.
    const text = `x${ESC}[2K${CR}briefboard 9.9.9`;
    writeManifest(root, text);
    let raw = '';
    try {
      JSON.parse(text);
    } catch (e) {
      raw = e.message;
    }
    // Measured on node v24.18.0. Asserted rather than assumed: a node that
    // stopped quoting the input would make the case below prove nothing, and
    // this says so instead of passing quietly.
    assert.ok(active(raw), `node no longer quotes the manifest in its message: ${shown(raw)}`);

    const res = runVersion(root);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(!active(res.stderr), `nothing a terminal acts on: ${shown(res.stderr)}`);
    // Node quotes the first sixteen characters of the input and then elides,
    // so what is asserted is the part of the fixture that reaches the message.
    assert.ok(res.stderr.includes(`${BS}x1b[2K${BS}x0dbrie`), shown(res.stderr));
  });

  // The same field, on the other command that opens with it. Two prints of one
  // string is what a single sanitiser is for, and the second one is easy to miss.
  it('escapes the same version in the line "briefboard update" opens with', () => {
    const root = makeProject();
    const version = `0.4.2${ESC}[2K${CR}package 9.9.9`;
    writeManifest(root, JSON.stringify({ version, files: {} }));

    // No --apply: this run classifies and prints, and writes nothing at all.
    const res = spawnSync(process.execPath, [BIN_PATH, 'update'], { cwd: root, encoding: 'utf8' });

    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(!active(res.stdout), `nothing a terminal acts on: ${shown(res.stdout)}`);
    assert.ok(
      res.stdout.includes(`this project's copy 0.4.2${BS}x1b[2K${BS}x0dpackage 9.9.9`),
      shown(res.stdout)
    );
  });

  it('leaves an ordinary version alone', () => {
    const root = makeProject();
    writeManifest(root, JSON.stringify({ version: '0.7.1-rc.2', files: {} }));

    const res = runVersion(root);

    assert.strictEqual(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes("this project's copy: 0.7.1-rc.2"), shown(res.stdout));
    assert.ok(!res.stdout.includes(`${BS}x`), `nothing ordinary is escaped: ${shown(res.stdout)}`);
  });
});
