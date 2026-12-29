'use strict';

// T-0370: a green suite does not mean a healthy repository artifact.
//
// Twice, one day apart, a worker committed `doc/eval/score.js` with a stray NUL
// among its digest separators (T-0365, 2026-08-25; T-0366, 2026-08-26). Each
// time the same chain ran: git saw the NUL, reclassified the file as BINARY,
// `core.autocrlf=true` therefore stopped normalising it, it went into the index
// with CRLF, and a ~400-line change read as a 1577-line — then a 1406-line —
// rewrite. Node parsed the file happily and the whole suite stayed green both
// times. Both were caught by a human noticing that a `--stat` looked wrong.
//
// So this file asserts three properties of what git STORES, not of what any
// module does:
//
//   1. no tracked file is binary except the ones named in BINARY below;
//   2. every tracked text file is stored with LF endings;
//   3. no tracked text file carries a control byte other than tab and newline.
//
// WHY THE INDEX SIDE AND NEVER THE WORKING TREE. `git ls-files --eol` prints two
// columns: `i/` is what git holds in the index (the blob), `w/` is what is on
// disk. On a `core.autocrlf=true` checkout — which is this project's — every
// text file in the working tree is legitimately CRLF, so a guard reading `w/`
// would fail on all 487 of them, or be written to tolerate CRLF and go blind to
// the exact defect it exists to catch. The `i/` column is the one that changed
// when score.js was reclassified, so the `i/` column is the one read here.
// `i/-text` is git's own "I have decided this is binary".
//
// Run with: npm test

require('./helpers/env.js');
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { tempDir } = require('./helpers/tmp.js');

const ROOT = path.join(__dirname, '..');

/**
 * The binary files this repository is allowed to track, each with the reason it
 * is here. WRITTEN DOWN, never derived from what git currently calls binary: a
 * list computed from the present state passes by construction, and would have
 * passed on both of the mornings above with score.js quietly on it. Adding a
 * real binary to the repository is meant to cost one deliberate line here.
 */
const BINARY = new Map([
  ['doc/img/demo.gif', 'the animated demo embedded in README.md — a real GIF'],
  ['doc/screenshots/board-light.png', 'the example project board in the light theme'],
  ['doc/screenshots/board-dark.png', 'the example project board in the dark theme'],
  ['doc/screenshots/execution-light.png', 'an isolated demo worker log in the light theme'],
  ['doc/screenshots/execution-dark.png', 'an isolated demo worker log in the dark theme'],
  ['doc/screenshots/review-light.png', 'a synthetic change in review in the light theme'],
  ['doc/screenshots/review-dark.png', 'a synthetic change in review in the dark theme'],
  ['doc/screenshots/attention-light.png', 'the sample Attention inbox in the light theme'],
  ['doc/screenshots/attention-dark.png', 'the sample Attention inbox in the dark theme'],
  ['doc/screenshots/storage-light.png', 'the example projects and file inventory in the light theme'],
  ['doc/screenshots/storage-dark.png', 'the example projects and file inventory in the dark theme'],
  ['doc/screenshots/insights-light.png', 'a synthetic Insights portfolio in the light theme'],
  ['doc/screenshots/insights-dark.png', 'a synthetic Insights portfolio in the dark theme'],
]);

/**
 * The bytes below 0x20 a text file may contain. Carriage return is deliberately
 * absent: a CR inside a file git still stores as `i/lf` is a line-ending
 * accident of exactly this class, and one was found by hand in
 * `doc/eval/README.md` on 2026-08-26. Tab and newline are the whole list.
 */
const ALLOWED_CONTROL = new Set([0x09, 0x0a]);

function git(args, { env = {}, input } = {}) {
  const res = spawnSync('git', args, {
    cwd: ROOT,
    input,
    env: { ...process.env, ...env },
    maxBuffer: 512 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

const gitPath = (p) => git(['rev-parse', '--git-path', p]).toString('utf8').trim();

/**
 * One record per tracked file, from a single `git ls-files --eol -z`. The `-z`
 * form is used so a path with a space or a non-ASCII character arrives whole
 * instead of quoted. Each record reads `i/<eol> w/<eol> attr/<attrs>\t<path>`.
 */
function trackedFiles(env) {
  return git(['ls-files', '--eol', '-z'], { env })
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const tab = record.indexOf('\t');
      const [index] = record.slice(0, tab).trim().split(/\s+/);
      return { indexEol: index.replace(/^i\//, ''), file: record.slice(tab + 1) };
    });
}

/**
 * The blob content of every given path, read out of the index in ONE
 * `git cat-file --batch`. Paths are passed as `:<path>`, which resolves through
 * the index rather than through the working copy — the same reason the `i/`
 * column is the one read above. `--batch` answers each request with a header
 * line `<oid> <type> <size>` followed by exactly <size> bytes and a newline.
 */
function blobs(files, env) {
  if (!files.length) return new Map();
  const out = git(['cat-file', '--batch'], { env, input: files.map((f) => `:${f}`).join('\n') + '\n' });
  const contents = new Map();
  let at = 0;
  for (const file of files) {
    const nl = out.indexOf(0x0a, at);
    const header = out.toString('utf8', at, nl);
    const size = Number(header.split(' ')[2]);
    if (!Number.isInteger(size)) throw new Error(`cat-file --batch did not resolve :${file} (${header})`);
    contents.set(file, out.subarray(nl + 1, nl + 1 + size));
    at = nl + 1 + size + 1;
  }
  return contents;
}

/**
 * The whole check, over one repository index. `env` lets a proof below point it
 * at a COPY of this repository's index instead of the real one.
 *
 * A file git already calls binary is left out of the content pass: its bytes are
 * reported once, as `unexpectedBinary`, instead of a second time as several
 * thousand control bytes.
 */
function inspect(env = {}) {
  const startGit = process.hrtime.bigint();
  const tracked = trackedFiles(env);
  const gitMs = Number(process.hrtime.bigint() - startGit) / 1e6;

  const unexpectedBinary = [];
  const notLf = [];
  const text = [];
  for (const { file, indexEol } of tracked) {
    if (indexEol === '-text') {
      if (!BINARY.has(file)) unexpectedBinary.push(file);
      continue;
    }
    if (BINARY.has(file)) continue;
    if (indexEol !== 'lf') notLf.push(`${file} (i/${indexEol})`);
    text.push(file);
  }

  const startContent = process.hrtime.bigint();
  const controlBytes = [];
  let bytes = 0;
  for (const [file, content] of blobs(text, env)) {
    bytes += content.length;
    let line = 1;
    for (let i = 0; i < content.length; i++) {
      const byte = content[i];
      if (byte === 0x0a) line++;
      else if (byte < 0x20 && !ALLOWED_CONTROL.has(byte)) {
        controlBytes.push(`${file}:${line} byte 0x${byte.toString(16).padStart(2, '0')} at offset ${i}`);
      }
    }
  }
  const contentMs = Number(process.hrtime.bigint() - startContent) / 1e6;

  return { tracked, unexpectedBinary, notLf, controlBytes, cost: { gitMs, contentMs, files: text.length, bytes } };
}

describe('what git stores is text, and stores it the same way for everyone (T-0370)', () => {
  let real;
  before(() => {
    real = inspect();
  });

  it('every tracked file git calls binary is one this repository named', () => {
    assert.deepStrictEqual(
      real.unexpectedBinary,
      [],
      'git stores these as binary, which silently turns line-ending normalisation off for them.\n' +
        'If one of them is genuinely binary, add it to BINARY with its reason; otherwise it has a stray byte in it:\n' +
        real.unexpectedBinary.map((f) => `  ${f}`).join('\n'),
    );
  });

  // Without this the list rots into a filter: an entry that no longer names a
  // tracked binary file is a hole nobody can see, and a path that stops being
  // binary would go on being exempt from the content pass below.
  it('every entry of the named list is a tracked file git really does call binary', () => {
    const byPath = new Map(real.tracked.map(({ file, indexEol }) => [file, indexEol]));
    for (const [file, why] of BINARY) {
      assert.strictEqual(byPath.get(file), '-text', `BINARY names ${file} (${why}), but git reports i/${byPath.get(file) ?? 'untracked'}`);
    }
  });

  it('every tracked text file is stored with LF endings', () => {
    assert.deepStrictEqual(
      real.notLf,
      [],
      `stored with CRLF, so every checkout of them differs from every other:\n${real.notLf.map((f) => `  ${f}`).join('\n')}`,
    );
  });

  it('no tracked text file carries a control byte other than tab and newline', () => {
    assert.deepStrictEqual(
      real.controlBytes,
      [],
      'a literal control byte belongs in a source file as an escape (\\u0007), never as the byte itself —\n' +
        'as the byte it makes git reclassify the file and the diff becomes unreadable:\n' +
        real.controlBytes.map((f) => `  ${f}`).join('\n'),
    );
  });
});

// Each assertion above is proved by putting the repository into the state it
// exists to catch and running the same `inspect()` over it.
//
// The state is injected into a COPY of this repository's real index — the object
// under test, with real git doing the classification — and never into a fixture
// that merely resembles it: a hand-written `i/-text` line would prove only that
// the parser above matches a string somebody typed. The real index is not
// touched, because `node --test` runs the suite's files as parallel children and
// a test that died halfway would leave a poisoned index for all of them and for
// whoever is working in the checkout. `GIT_OBJECT_DIRECTORY` sends the injected
// blobs to a temporary store, with the real one as an alternate for reading, so
// the repository's own object database gains nothing either.
describe('the check fails on each state it guards against (T-0370)', () => {
  const TARGET = 'server/parser.js';
  let env;
  let original;

  before(() => {
    const dir = tempDir('briefboard-index-');
    const indexCopy = path.join(dir, 'index');
    fs.copyFileSync(path.resolve(ROOT, gitPath('index')), indexCopy);
    const objects = path.join(dir, 'objects');
    fs.mkdirSync(objects);
    env = {
      GIT_INDEX_FILE: indexCopy,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.resolve(ROOT, gitPath('objects')),
    };
    original = git(['cat-file', 'blob', `:${TARGET}`], { env });
  });

  /** Replace TARGET's blob in the index copy, and report what inspect() sees. */
  function withBlob(content) {
    const sha = git(['hash-object', '-w', '--stdin'], { env, input: content }).toString('utf8').trim();
    git(['update-index', '--add', '--cacheinfo', `100644,${sha},${TARGET}`], { env });
    return inspect(env);
  }

  /** The real file with one byte spliced in, which is how both defects arrived. */
  const spliced = (byte) => Buffer.concat([original.subarray(0, 200), Buffer.from([byte]), original.subarray(200)]);

  it('the copy starts clean, or every case below would pass for the wrong reason', () => {
    const clean = inspect(env);
    assert.deepStrictEqual([clean.unexpectedBinary, clean.notLf, clean.controlBytes], [[], [], []]);
  });

  // The NUL case is what happened to score.js twice, and two assertions read it;
  // one injection answers both, and a full inspect() costs about 0.7s.
  let nul;
  const withNul = () => (nul ??= withBlob(spliced(0x00)));

  it('a NUL makes git call the file binary, and the check says so', () => {
    assert.deepStrictEqual(withNul().unexpectedBinary, [TARGET]);
  });

  it('a file stored with CRLF is reported, though the working tree is CRLF too', () => {
    const found = withBlob(Buffer.from(original.toString('utf8').replace(/\n/g, '\r\n')));
    assert.deepStrictEqual(found.notLf, [`${TARGET} (i/crlf)`]);
  });

  it('a stray control byte in a file git still calls text is reported', () => {
    const found = withBlob(spliced(0x01));
    // The point of this case: git is NOT fooled into calling it binary, so the
    // two assertions above see nothing and only the content pass catches it.
    assert.deepStrictEqual(found.unexpectedBinary, []);
    assert.deepStrictEqual(found.notLf, []);
    assert.deepStrictEqual(
      found.controlBytes.map((entry) => entry.replace(/:\d+ /, ' ')),
      [`${TARGET} byte 0x01 at offset 200`],
    );
  });

  // Measured while writing this, and it decides nothing about the design but a
  // reader would otherwise wonder: a CR that is not part of a CRLF makes git
  // call the file binary outright, so the pass that catches it is the first one
  // and not the content pass that excludes CR from ALLOWED_CONTROL. Excluding it
  // there stays worth its line — it is the check that does not depend on which
  // version of git's heuristic is installed.
  it('a stray CR is caught, whichever pass gets to it', () => {
    const found = withBlob(spliced(0x0d));
    const reported = [...found.unexpectedBinary, ...found.notLf, ...found.controlBytes];
    assert.ok(
      reported.some((entry) => entry.startsWith(TARGET)),
      `a lone CR in ${TARGET} went unreported: ${JSON.stringify(reported)}`,
    );
  });

  it('a named binary file is exempt from all three, and only where it is named', () => {
    const found = withNul();
    assert.ok(!found.unexpectedBinary.includes('doc/img/demo.gif'), 'the named GIF is not reported');
    assert.ok(!found.controlBytes.some((e) => e.startsWith('doc/img/demo.gif')), 'and its bytes are not scanned');
    assert.deepStrictEqual(found.unexpectedBinary, [TARGET], 'while an unnamed file with the same byte is');
  });

  it('the working-tree column would have found nothing, which is why it is not read', () => {
    // The measurement behind the comment at the top of this file: on this
    // checkout git reports w/crlf for a file whose blob is clean LF. A guard
    // reading that column is either always red or written to ignore CRLF, and
    // there is no third option.
    const eol = git(['ls-files', '--eol', '--', TARGET]).toString('utf8');
    const [indexEol, workEol] = eol.trim().split(/\s+/);
    assert.strictEqual(indexEol, 'i/lf', 'the blob is stored LF');
    assert.ok(workEol === 'w/crlf' || workEol === 'w/lf', `unexpected working-tree column ${workEol}`);
  });
});
