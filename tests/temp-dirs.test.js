'use strict';

// T-0261: the suite left its temporary directories behind — 118766 `briefboard-*`
// in %TEMP% on the machine this was found on, growing by a few hundred every run,
// on a %TEMP% this repository measures teardown and spawn latency in.
//
// Every case below runs a THROWAWAY suite that really creates a directory through
// tests/helpers/tmp.js and then ends the way a test really ends: green, failed, or
// cut off at `--test-timeout`. The last two are the point (T-0258): a removal
// written as the last line of a test body is skipped exactly when it is needed.
//
// WHAT IS COUNTED, AND WHY IT IS NOT %TEMP%. Each fixture is given a temporary
// directory of its OWN as its %TEMP%, and what is asserted is what is left in
// that one. A count over the machine's %TEMP% cannot work here: under four
// concurrent suites it sees the directories of runs that have nothing to do with
// this one, and would fail — or pass — on their timing. What this run created is
// something only this run can know, so the fixture reports the path it made and
// the assertion is about that path.
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { tempDir } = require('./helpers/tmp.js');

const HELPER = path.join(__dirname, 'helpers', 'tmp.js');
const FIXTURE_TIMEOUT_MS = 2000;
// Above the fixture's own limit, so a fixture that hangs is ended by the runner
// under test and not by this spawn — otherwise the hook whose behaviour is the
// subject would never get to run.
const SPAWN_TIMEOUT_MS = 60000;

const q = (value) => JSON.stringify(value);

// Written in single-quoted pieces, which `stripProse` empties: the raw fixture
// below has to spell the very call tests/suite-hygiene.test.js bans, and a file
// that names a mine in order to stage it must not be caught by the rule (T-0138).
const PREAMBLE = [
  "'use strict';",
  "const { it } = require('node:test');",
  "const fs = require('node:fs');",
  '// The path this fixture made, handed back so the assertion is about the',
  '// directory this run created and not about a count of somebody else’s.',
  'const report = (dir) => fs.writeFileSync(process.env.MADE_DIR, dir);',
];

const viaHelper = (body) =>
  [...PREAMBLE, `const { tempDir } = require(${q(HELPER)});`, `const make = () => report(tempDir('briefboard-tmpguard-'));`, ...body].join('\n');

const viaRawMkdtemp = (body) =>
  [
    ...PREAMBLE,
    "const os = require('node:os');",
    "const path = require('node:path');",
    'const make = () => report(',
    "  fs.mkdtempSync(path.join(os.tmpdir(), 'briefboard-tmpguard-raw-'))",
    ');',
    ...body,
  ].join('\n');

const PASSES = ["it('passes', () => { make(); });"];
const FAILS = ["it('fails', () => { make(); throw new Error('the body of this test failed'); });"];
const HANGS = ["it('hangs', async () => { make(); await new Promise(() => {}); });"];

/**
 * Runs `source` as a suite of its own, with a %TEMP% of its own, and reports the
 * path the fixture made along with whatever is still in that %TEMP% afterwards.
 */
function runFixture(source) {
  const home = tempDir('briefboard-tmpguard-home-');
  const ownTemp = path.join(home, 'temp');
  fs.mkdirSync(ownTemp);
  const madeFile = path.join(home, 'made');
  const file = path.join(home, 'fixture.test.js');
  fs.writeFileSync(file, source);

  // node:test sets NODE_TEST_CONTEXT in this process; inherited, it makes the
  // nested runner serialize to its parent instead of reporting (tests/hermetic-env.test.js).
  const env = { ...process.env, MADE_DIR: madeFile, TMPDIR: ownTemp, TMP: ownTemp, TEMP: ownTemp };
  delete env.NODE_TEST_CONTEXT;

  const res = spawnSync(process.execPath, ['--test', `--test-timeout=${FIXTURE_TIMEOUT_MS}`, file], {
    cwd: home,
    encoding: 'utf8',
    env,
    timeout: SPAWN_TIMEOUT_MS,
  });

  return {
    status: res.status,
    out: `${res.stdout}${res.stderr}`,
    ownTemp,
    made: fs.existsSync(madeFile) ? fs.readFileSync(madeFile, 'utf8') : '',
    left: fs.readdirSync(ownTemp).filter((name) => name.startsWith('briefboard-')),
  };
}

// The fixture has to have really made a directory, in the %TEMP% it was given.
// Without this the assertions below would all hold for a fixture that created
// nothing at all — the check would be about the fixture and not about the
// teardown (T-0182).
function reallyMadeOne(run) {
  assert.notStrictEqual(run.made, '', `the fixture created no directory at all:\n${run.out}`);
  assert.ok(
    run.made.startsWith(run.ownTemp),
    `the fixture wrote to ${run.made} instead of the %TEMP% it was given (${run.ownTemp})`
  );
}

describe('a test file removes the temporary directories it made (T-0261)', () => {
  it('a test that passes leaves none behind', () => {
    const run = runFixture(viaHelper(PASSES));
    assert.strictEqual(run.status, 0, run.out);
    reallyMadeOne(run);
    assert.strictEqual(fs.existsSync(run.made), false, `${run.made} outlived the run that made it`);
    assert.deepStrictEqual(run.left, []);
  });

  // The two cases the last line of a test body never reaches (T-0258).
  it('a test that FAILS leaves none behind', () => {
    const run = runFixture(viaHelper(FAILS));
    assert.notStrictEqual(run.status, 0, 'the fixture was supposed to fail');
    assert.match(run.out, /the body of this test failed/, 'it failed for some other reason');
    reallyMadeOne(run);
    assert.strictEqual(
      fs.existsSync(run.made),
      false,
      `${run.made} outlived a test that failed — the cleanup is not in a teardown`
    );
    assert.deepStrictEqual(run.left, []);
  });

  it('a test cut off at --test-timeout leaves none behind', () => {
    const run = runFixture(viaHelper(HANGS));
    assert.notStrictEqual(run.status, 0, 'the fixture was supposed to be cut off');
    reallyMadeOne(run);
    assert.strictEqual(
      fs.existsSync(run.made),
      false,
      `${run.made} outlived a test the runner ended at its time limit`
    );
    assert.deepStrictEqual(run.left, []);
  });

  // What the three above are worth: the same three fixtures, with the directory
  // taken straight from mkdtemp instead of from the helper, leak every time. This
  // is the suite as it stood before this task, reproduced.
  it('and the same fixtures leak when the directory does not come from the helper', () => {
    for (const [name, body] of [['passes', PASSES], ['fails', FAILS], ['hangs', HANGS]]) {
      const run = runFixture(viaRawMkdtemp(body));
      reallyMadeOne(run);
      assert.strictEqual(
        fs.existsSync(run.made),
        true,
        `${name}: a raw mkdtempSync was cleaned up by something, so the checks above prove nothing`
      );
      assert.deepStrictEqual(run.left, [path.basename(run.made)], `${name}: unexpected leftovers`);
    }
  });
});

// T-0450. Eleven test files had a between-tests hook removing a temporary
// PROJECT root with a bare fs.rmSync, and ten of them now report instead of
// throwing (removeOrReport, T-0410). What makes that safe is not the hook: it is
// that the root came from tempDir() above, so the `after()` in helpers/tmp.js
// removes it AGAIN, on removeTree's budget, and fails the file if it cannot.
// The card was filed against generalising T-0410's fix, so the coverage it rests
// on is asserted here rather than argued: the three cases below are "the second
// removal happens", "without it the same hook leaks", and "it still throws".
const RM_HELPER = path.join(__dirname, 'helpers', 'rm.js');

// A hook that gives up on EVERY attempt, without needing a holder: the injected
// `rm` is removeOrReport's own seam (tests/rm-helper.test.js), and it makes the
// give-up deterministic and the same on every platform.
const GIVES_UP = [
  `const { removeOrReport } = require(${q(RM_HELPER)});`,
  "const { afterEach } = require('node:test');",
  'const alwaysHeld = () => { const e = new Error("held"); e.code = "EPERM"; throw e; };',
  'let made;',
  'afterEach(() => { removeOrReport(made, { rm: alwaysHeld }); });',
  "it('passes', () => { made = makeAndReport(); });",
];

// `make()` in the two builders above returns nothing, and a hook needs the path
// as a value.
const REPORTING_MAKE = ['const makeAndReport = () => { const d = madeDir(); report(d); return d; };'];

const givesUpViaHelper = () =>
  [
    ...PREAMBLE,
    `const { tempDir } = require(${q(HELPER)});`,
    "const madeDir = () => tempDir('briefboard-tmpguard-');",
    ...REPORTING_MAKE,
    ...GIVES_UP,
  ].join('\n');

const givesUpViaRawMkdtemp = () =>
  [
    ...PREAMBLE,
    "const os = require('node:os');",
    "const path = require('node:path');",
    "const madeDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'briefboard-tmpguard-raw-'));",
    ...REPORTING_MAKE,
    ...GIVES_UP,
  ].join('\n');

// helpers/tmp.js destructures removeTree at load, so replacing the export BEFORE
// requiring it is what puts a failing removal under the hook whose behaviour is
// the subject — without waiting out removeTree's real 45 s budget.
const secondRemovalFails = (patched) =>
  [
    ...PREAMBLE,
    `const rm = require(${q(RM_HELPER)});`,
    patched ? 'rm.removeTree = async () => { throw new Error("still held by something"); };' : '',
    `const { tempDir } = require(${q(HELPER)});`,
    "it('passes', () => { report(tempDir('briefboard-tmpguard-')); });",
  ].join('\n');

describe('a hook that reports instead of throwing is covered by the end of the file (T-0450)', () => {
  it('the directory it gave up on is gone when the file ends, and the file is green', () => {
    const run = runFixture(givesUpViaHelper());

    reallyMadeOne(run);
    // Without this the run would say nothing: a hook whose removal SUCCEEDED
    // would leave exactly the same green file and empty %TEMP% (T-0182).
    assert.match(
      run.out,
      /could not be removed between tests \(EPERM\)/,
      `the hook did not give up at all, so this run proves nothing:\n${run.out}`
    );
    assert.strictEqual(run.status, 0, `a green file was failed by its cleanup:\n${run.out}`);
    assert.strictEqual(fs.existsSync(run.made), false, `${run.made} outlived the run that made it`);
    assert.deepStrictEqual(run.left, []);
  });

  // What that is worth. The same hook, giving up the same way, on a directory
  // that never went through tempDir(): nothing removes it and the file is still
  // green. So the coverage is what makes the softening safe, and a hook softened
  // over a directory the helper does not know about is a silent leak.
  it('and the same hook leaks when the directory did not come from the helper', () => {
    const run = runFixture(givesUpViaRawMkdtemp());

    reallyMadeOne(run);
    assert.strictEqual(run.status, 0, run.out);
    assert.strictEqual(
      fs.existsSync(run.made),
      true,
      'a raw mkdtempSync was cleaned up by something, so the check above proves nothing'
    );
    assert.deepStrictEqual(run.left, [path.basename(run.made)]);
    fs.rmSync(run.made, { recursive: true, force: true });
  });

  it('and that second removal fails the file when it cannot remove', () => {
    const patched = runFixture(secondRemovalFails(true));
    const plain = runFixture(secondRemovalFails(false));

    // The fixture has to be green without the patch, or the failure below would
    // be the fixture's own and not the hook's.
    assert.strictEqual(plain.status, 0, `the unpatched fixture was not green:\n${plain.out}`);
    assert.notStrictEqual(patched.status, 0, `a removal that failed did not fail the file:\n${patched.out}`);
    assert.match(patched.out, /temporary directories this file could not remove/, patched.out);
    assert.match(patched.out, /still held by something/, patched.out);
  });
});
