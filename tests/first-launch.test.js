'use strict';

require('./helpers/env.js');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { waitForBanner } = require('./helpers/board.js');
const { fetch, waitForExit, stopProcess } = require('./helpers/bounded.js');
const { answerOf, readJson } = require('./helpers/response.js');
const { tempDir } = require('./helpers/tmp.js');

const cli = path.resolve(__dirname, '../bin/briefboard-init.mjs');
function launch(t, cwd, env = {}) {
  const proc = spawn(process.execPath, [cli], {
    cwd,
    env: { ...process.env, PORT: 'auto', BRIEFBOARD_WATCHDOG_MS: 'off', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => stopProcess(proc));
  const output = { stdout: '', stderr: '' };
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', chunk => { output.stdout += chunk; });
  proc.stderr.on('data', chunk => { output.stderr += chunk; });
  return { proc, output, banner: () => waitForBanner(proc, () => output) };
}

function project() {
  const dir = fs.realpathSync(tempDir('briefboard café 日本-'));
  const result = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return dir;
}

it('opens the enclosing Git project without a prompt or inherited commands and reuses the live URL', async t => {
  const dir = project();
  const sub = path.join(dir, 'src');
  fs.mkdirSync(sub);
  const own = ['AGENTS.md', 'CLAUDE.md', '.gitignore'];
  for (const rel of own) fs.writeFileSync(path.join(dir, rel), 'original\n');
  const board = launch(t, sub, {
    AGENTBOARD_HOST: '0.0.0.0', AGENTBOARD_ROOT: sub,
    BRIEFBOARD_WORKER_CMD: 'node -v', BRIEFBOARD_SESSION_CMD: 'node -v',
    BRIEFBOARD_ORCHESTRATOR_CMD: 'node -v', BRIEFBOARD_REVIEW_CMD: 'node -v',
  });
  const port = await board.banner();
  const url = 'http://127.0.0.1:' + port;
  assert.ok(board.output.stdout.includes(url));
  assert.match(board.output.stdout, /first commit/);
  assert.match(board.output.stdout, /\.gitignore/);
  assert.deepEqual(fs.readdirSync(sub), []);
  for (const rel of own) assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), 'original\n');
  const manifest = path.join(dir, '.briefboard/installed.json');
  const before = fs.readFileSync(manifest, 'utf8');
  assert.ok(JSON.parse(before).files['server/server.js']);
  const meta = await readJson(await fetch(url + '/api/board'));
  assert.equal(meta.project.name, path.basename(dir), answerOf(meta));
  assert.equal(meta.sessions.worker, false, answerOf(meta));
  assert.equal(meta.sessions.orchestrator, false, answerOf(meta));
  assert.equal(meta.sessions.enabled, false, answerOf(meta));
  const next = launch(t, dir);
  assert.equal(await waitForExit(next.proc), 0, next.output.stderr);
  assert.ok(next.output.stdout.includes('Already running. Open ' + url), next.output.stdout);
  assert.equal(fs.readFileSync(manifest, 'utf8'), before);
});

it('opens an existing board from the package even if the local server was changed and Git is absent', async t => {
  const root = project();
  fs.mkdirSync(path.join(root, '.briefboard'));
  const file = path.join(root, '.briefboard/installed.json');
  const before = JSON.stringify({ version: '0.7.1', files: { 'server/server.js': 'unchanged' } });
  fs.writeFileSync(file, before);
  fs.mkdirSync(path.join(root, 'server'));
  fs.writeFileSync(path.join(root, 'server/server.js'), 'throw Error("project server executed");');
  const board = launch(t, root, { PATH: '' });
  await board.banner();
  assert.match(board.output.stdout, /Install Git/);
  assert.match(board.output.stdout, /No agent CLI detected/);
  assert.match(board.output.stdout, /npx briefboard update/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.existsSync(path.join(root, 'tools')), false);
});

it('refuses a linked install directory before creating files', async t => {
  const root = project();
  const target = fs.realpathSync(tempDir('briefboard-outside-'));
  fs.symlinkSync(target, path.join(root, 'ui'), 'junction');
  const board = launch(t, root);
  assert.equal(await waitForExit(board.proc), 1);
  assert.match(board.output.stderr, /links or special files/);
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(fs.existsSync(path.join(root, 'server')), false);
});
