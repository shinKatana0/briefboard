'use strict';

// T-0119: the board spawns a worker session with the environment inherited, so
// its own BRIEFBOARD_* settings are visible inside the session. Ten tests that
// assert the shipped defaults failed there while the same tree was green for the
// orchestrator, and the worker reported the tree as broken.
//
// Every case here runs a THROWAWAY fixture test file under a deliberately
// polluted environment — the situation that broke, reproduced — so what is
// asserted is the neutraliser's real effect and not this process's own luck.
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const { PRODUCT_ENV_VARS, REDIRECTED_ENV_VARS } = require('./helpers/env.js');
const { tempDir } = require('./helpers/tmp.js');

const REPO_ROOT = path.join(__dirname, '..');
const NEUTRALISER = path.join(__dirname, 'helpers', 'env.js');
const PARSER = path.join(REPO_ROOT, 'server', 'parser.js');

// A value for every variable the product reads, all of them wrong on purpose.
const POLLUTED = {
  AGENTBOARD_HOST: '10.0.0.1',
  AGENTBOARD_ROOT: os.tmpdir(),
  BRIEFBOARD_ALLOWED_HOSTS: 'a-board-that-is-not-this-one.example',
  // The registry of a machine that is not this one: unset, this is the real
  // home of whoever runs the suite, which is why the neutraliser redirects it
  // instead of deleting it (T-0375).
  BRIEFBOARD_HOME: path.join(os.tmpdir(), 'a-briefboard-home-that-is-not-this-one'),
  BRIEFBOARD_LOCK_TIMEOUT_MS: '2500',
  // A model server that is not this one, and deliberately not 11434: nothing in
  // this suite may dial the port a real Ollama listens on (T-0347).
  BRIEFBOARD_MODEL_NAME: 'a-model-from-the-machine',
  BRIEFBOARD_MODEL_TIMEOUT_MS: '999',
  BRIEFBOARD_MODEL_URL: 'http://a-model-server-that-is-not-this-one.invalid/v1',
  BRIEFBOARD_NAME: 'a board that is not this one',
  BRIEFBOARD_ORCHESTRATOR_CMD: 'node -e "0"',
  BRIEFBOARD_PROFILES: 'inherited=--from-the-machine',
  BRIEFBOARD_REVIEW_CMD: 'node -e "0"',
  BRIEFBOARD_SESSION_CMD: 'node -e "0"',
  BRIEFBOARD_SESSION_MAX: '9',
  BRIEFBOARD_SETUP_UI: '1',
  BRIEFBOARD_SETUP_CMD: 'node -e "0"',
  BRIEFBOARD_STORAGE_ALERTS: 'not a trusted alert configuration',
  BRIEFBOARD_STORAGE_ROOTS: 'not a trusted storage configuration',
  BRIEFBOARD_SILENCE_MS: '7',
  BRIEFBOARD_TEST_LOCK_MS: '11',
  BRIEFBOARD_TEST_LOCK_NOTICE_MS: '13',
  BRIEFBOARD_TEST_TIMEOUT_MS: '1234',
  BRIEFBOARD_TOKENS_MODE: 'last',
  BRIEFBOARD_TOKENS_RE: 'inherited',
  BRIEFBOARD_WORKER_CMD: 'node -e "0"',
  HOST: '10.0.0.1',
  MAX_SSE_CLIENTS: '3',
  PORT: '4321',
};

// fs.realpathSync: on macOS os.tmpdir() is a symlink, and the fixture below is
// spawned with this path as its cwd.
function tmpDir(prefix) {
  return fs.realpathSync(tempDir(prefix));
}

function runFixture(source, extraEnv = {}) {
  const dir = tmpDir('briefboard-hermetic-');
  const file = path.join(dir, 'fixture.test.js');
  fs.writeFileSync(file, source);
  // node:test sets NODE_TEST_CONTEXT in this process; inherited, it makes the
  // nested runner serialize to its parent instead of reporting.
  const env = { ...process.env, ...POLLUTED, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ['--test', '--test-timeout=60000', file], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 60000,
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

const q = (value) => JSON.stringify(value);

// Reports which product variables are still visible — in this process and in a
// child it spawns, since a test's children inherit whatever it did not clean.
function leakFixture({ neutralise }) {
  return `'use strict';
${neutralise ? `require(${q(NEUTRALISER)});\n` : ''}const { it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const NAMES = ${q(PRODUCT_ENV_VARS.filter((n) => !(n in REDIRECTED_ENV_VARS)))};

it('this process sees no product variable', () => {
  assert.deepStrictEqual(NAMES.filter((n) => process.env[n] !== undefined), []);
});

it('a child process sees no product variable either', () => {
  const res = spawnSync(process.execPath, ['-p', 'JSON.stringify(process.env)'], { encoding: 'utf8' });
  const childEnv = JSON.parse(res.stdout);
  assert.deepStrictEqual(NAMES.filter((n) => childEnv[n] !== undefined), []);
});
`;
}

// server/parser.js reads BRIEFBOARD_LOCK_TIMEOUT_MS once at load (T-0081), which
// is why the neutraliser has to run before the first require of product code.
// The fixture sets its own tiny budget the way a real test does and then reads
// the budget the module actually used back out of the timeout message, which
// names it (T-0182). With the require in the wrong order the module still holds
// the inherited 2500ms and says so in the failure.
//
// It used to time the call instead — `elapsed < 1200` — which is the mine T-0184
// took out of lock.test.js: elapsed time is evidence about the machine, and it
// stands in for the fact only as long as no scheduler disagrees (T-0191).
function loadOrderFixture({ neutraliseFirst }) {
  const neutralise = `require(${q(NEUTRALISER)});\nprocess.env.BRIEFBOARD_LOCK_TIMEOUT_MS = '60';`;
  const load = `const { withFileLock, LOCK_TIMEOUT_CODE } = require(${q(PARSER)});`;
  return `'use strict';
${neutraliseFirst ? `${neutralise}\n${load}` : `${load}\n${neutralise}`}
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

it('parser.js uses the budget this file set, not the inherited one', () => {
  const target = process.env.LOCK_TARGET;
  fs.writeFileSync(target, '');
  fs.writeFileSync(target + '.lock', '123456 ' + Date.now() + '\\n');
  assert.throws(() => withFileLock(target, () => {}), (e) => {
    assert.strictEqual(e.code, LOCK_TIMEOUT_CODE);
    assert.match(e.message, /after 60ms/, 'the budget came from the environment: ' + e.message);
    return true;
  });
});
`;
}

// T-0375: BRIEFBOARD_HOME is the one product variable the neutraliser must NOT
// simply delete. Deleted, it falls back to `~/.briefboard` - the real home of
// whoever runs the suite - and every board a test starts would file its registry
// entry there, with the ones a test kills hard staying for good. The fixture
// asks server/trace.js itself where it would write, so what is asserted is the
// path the product computes and not a copy of the rule.
const TRACE = path.join(REPO_ROOT, 'server', 'trace.js');

function homeFixture({ neutralise }) {
  return `'use strict';
${neutralise ? `require(${q(NEUTRALISER)});
` : ''}const { it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { boardsDir } = require(${q(TRACE)});

it('the registry is not the machine own, and not the polluted one either', () => {
  const dir = boardsDir();
  assert.ok(
    !dir.startsWith(path.join(os.homedir(), '.briefboard')),
    'a board started here would file itself in the real home: ' + dir
  );
  assert.ok(!dir.includes('a-briefboard-home-that-is-not-this-one'), 'the inherited value was used: ' + dir);
});
`;
}

describe('the suite brings its own environment (T-0119)', () => {
  it('a test file run under the board\'s environment sees none of it', () => {
    const { status, out } = runFixture(leakFixture({ neutralise: true }));
    assert.strictEqual(status, 0, out);
  });

  it('without the neutraliser the very same fixture fails', () => {
    const { status, out } = runFixture(leakFixture({ neutralise: false }));
    assert.notStrictEqual(status, 0, 'the check has no teeth: a polluted environment passed it');
    assert.match(out, /BRIEFBOARD_SESSION_CMD/);
  });

  it('neutralises before a module under test reads the environment at load', () => {
    const target = path.join(tmpDir('briefboard-hermetic-lock-'), 'backlog.md');
    const { status, out } = runFixture(loadOrderFixture({ neutraliseFirst: true }), {
      LOCK_TARGET: target,
    });
    assert.strictEqual(status, 0, out);
  });

  it('and the same fixture fails when the neutraliser runs after that require', () => {
    const target = path.join(tmpDir('briefboard-hermetic-lock-'), 'backlog.md');
    const { status, out } = runFixture(loadOrderFixture({ neutraliseFirst: false }), {
      LOCK_TARGET: target,
    });
    assert.notStrictEqual(status, 0, 'a late neutralisation has to be detectable');
    assert.match(out, /the budget came from the environment/);
  });

  it('the board registry of a test is never the machine own (T-0375)', () => {
    const { status, out } = runFixture(homeFixture({ neutralise: true }));
    assert.strictEqual(status, 0, out);
  });

  it('and without the neutraliser the very same fixture fails', () => {
    const { status, out } = runFixture(homeFixture({ neutralise: false }));
    assert.notStrictEqual(status, 0, 'the check has no teeth: an inherited BRIEFBOARD_HOME passed it');
    assert.match(out, /the inherited value was used/);
  });

  it('preserves the executable search path for tools and their children', () => {
    const marker = tmpDir('briefboard-path-');
    const { status, out } = runFixture(`
      const assert = require('node:assert/strict');
      const { spawnSync } = require('node:child_process');
      process.env.PATH = ${q(marker)};
      require(${q(NEUTRALISER)});
      assert.strictEqual(process.env.PATH, ${q(marker)});
      const child = spawnSync(process.execPath, ['-p', 'process.env.PATH'], {
        encoding: 'utf8', timeout: 60000,
      });
      assert.strictEqual(child.status, 0, child.stderr);
      assert.strictEqual(child.stdout.trim(), ${q(marker)});
    `);
    assert.strictEqual(status, 0, out);
  });

  it('knows every variable the product reads', () => {
    const files = [];
    for (const dir of ['server', 'tools', 'bin']) {
      for (const name of fs.readdirSync(path.join(REPO_ROOT, dir))) {
        if (/\.(js|mjs)$/.test(name)) files.push(path.join(REPO_ROOT, dir, name));
      }
    }
    const used = new Set();
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      // Direct reads, plus the constants sessions.js indirects through.
      for (const m of text.matchAll(/process\.env\.([A-Z_][A-Z0-9_]*)/g)) used.add(m[1]);
      for (const m of text.matchAll(/_ENV\s*=\s*'([A-Z_][A-Z0-9_]*)'/g)) used.add(m[1]);
    }
    // Agent discovery reads the same executable search path as Git and npm.
    // Only PATH is inherited infrastructure. All app settings remain covered.
    assert.ok(used.has('PATH'));
    assert.ok(!PRODUCT_ENV_VARS.includes('PATH'));
    used.delete('PATH');
    const missing = [...used].filter((name) => !PRODUCT_ENV_VARS.includes(name)).sort();
    // Both lists are read from the neutraliser: a variable it redirects is one
    // it knows about, and the point of the check is that none is unknown to it.
    assert.deepStrictEqual(
      missing,
      [],
      `add these to PRODUCT_ENV_VARS in tests/helpers/env.js: ${missing.join(', ')}`
    );
  });
});
