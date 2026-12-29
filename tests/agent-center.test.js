'use strict';

require('./helpers/env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');
const { fetch } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeTree } = require('./helpers/rm.js');

async function example(t) {
  const root = tempDir('board-agents-');
  t.after(() => removeTree(root));
  const project = path.join(root, 'demo café');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'synthetic cli');
  for (const dir of [project, home, bin]) fs.mkdirSync(dir);
  const suffix = process.platform === 'win32' ? '.exe' : '';
  for (const name of ['codex', 'claude', 'kimi']) {
    fs.writeFileSync(path.join(bin, name + suffix), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  }
  const git = (...args) => exec('git', args, { cwd: project, timeout: SPAWN_WAIT_BUDGET_MS });
  await git('init', '-q');
  const commit = () => git('-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'Initial');
  return {
    project, home, commit, bin, suffix,
    async launch(overrides = {}) {
      const board = await startBoard(project, {
        BRIEFBOARD_SETUP_UI: '1', BRIEFBOARD_HOME: home,
        PATH: bin + path.delimiter + process.env.PATH, ...overrides,
      });
      const url = board.baseUrl + '/api/agents';
      const get = () => fetch(url).then(r => r.json());
      const post = (body, headers = {}) => fetch(url, {
        method: 'POST', body: JSON.stringify(body),
        headers: {
          Origin: board.baseUrl, 'Content-Type': 'application/json',
          'X-BriefBoard-Action': 'agent-presets', ...headers,
        },
      });
      const roles = () => fetch(board.baseUrl + '/api/board').then(r => r.json()).then(data => data.sessions);
      return { get, post, roles, url, stop: () => board.stop() };
    },
  };
}

test('local presets select fixed tools, change live roles, persist and require activation on reopening', async t => {
  const f = await example(t);
  let b = await f.launch();
  try {
    const initial = await b.get();
    assert.equal(initial.editable, true);
    assert.deepEqual(initial.detected, ['codex', 'claude', 'kimi']);
    assert.equal(initial.enrolled, false);
    assert.equal(JSON.stringify(initial).includes('synthetic cli'), false);
    const request = { revision: initial.revision, worker: 'claude:moonshot', reviewer: 'codex', confirm: true };
    const refused = await b.post(request);
    assert.equal(refused.status, 409);
    const reason = await refused.json();
    assert.equal(reason.error, 'git');
    const { loadUiScript, createSandbox, runInSandbox } = require('./helpers/ui-harness');
    for (const [lang, hint] of [['en', 'first commit'], ['ru', 'первый коммит'], ['ja', '最初のコミット']]) {
      const sandbox = createSandbox({ storage: { lang } });
      sandbox.reason = reason;
      const message = runInSandbox(loadUiScript(), sandbox, 'agentSaveError(reason.error)');
      assert.ok(message.includes(hint), message);
    }
    await f.commit();
    assert.equal((await b.post(request)).status, 200);
    assert.equal((await b.roles()).worker, true);
    assert.equal((await b.roles()).orchestrator, true);
    const enabled = await b.get();
    assert.deepEqual(enabled.active, { worker: 'claude:moonshot', reviewer: 'codex' });
    assert.deepEqual(enabled.saved, enabled.active);
    assert.equal((await b.post(request)).status, 409);
    assert.equal((await b.post({ revision: enabled.revision, worker: 'kimi', confirm: true })).status, 200);
    assert.equal((await b.roles()).orchestrator, false);
    assert.equal((await b.roles()).worker, true);
    const current = await b.get();
    assert.deepEqual(current.active, { worker: 'kimi' });
    assert.equal((await b.post({ revision: current.revision, disable: true, confirm: true })).status, 200);
    assert.equal((await b.roles()).worker, false);
    assert.equal(fs.existsSync(path.join(f.project, '.briefboard', 'sessions')), false);
    await b.stop();
    b = await f.launch();
    const restarted = await b.get();
    assert.deepEqual(restarted.saved, { worker: 'kimi' });
    assert.deepEqual(restarted.active, {});
    assert.equal((await b.roles()).worker, false);
    assert.equal((await b.post({ revision: restarted.revision, worker: 'kimi', confirm: true })).status, 200);
    assert.equal((await b.roles()).worker, true);
  } finally { await b.stop(); }
});

test('rejects cross-origin, proxied, stale, malformed and command-bearing preset writes', async t => {
  const f = await example(t);
  const b = await f.launch();
  try {
    const state = await b.get();
    const req = { revision: state.revision, worker: 'codex', confirm: true };
    for (const headers of [{ Origin: 'https://example.invalid' }, { Origin: '' }, { 'X-Forwarded-For': '127.0.0.1' },
      { 'X-BriefBoard-Action': '' }]) {
      assert.equal((await b.post(req, headers)).status, 403);
    }
    assert.equal((await b.post(req, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await fetch(b.url, { headers: { Via: 'proxy' } })).status, 403);
    for (const bad of [{ worker: 'codex --other' }, { file: '/other' }, { reviewer: ['kimi'] },
      { worker: 'custom' }, { confirm: false }, { disable: true }, { worker: 'codex:other' }]) {
      assert.equal((await b.post({ ...req, ...bad })).status, 400);
    }
    assert.equal((await b.get()).revision, state.revision);
    assert.equal(fs.existsSync(path.join(f.home, 'agents')), false);
  } finally { await b.stop(); }
});

test('plain and custom boards preserve their existing settings', async t => {
  const f = await example(t);
  for (const options of [{ BRIEFBOARD_SETUP_UI: '' }, { BRIEFBOARD_WORKER_CMD: 'node PRIVATE_EXAMPLE' }]) {
    const b = await f.launch(options);
    try {
      const state = await b.get();
      assert.equal(state.editable, false);
      assert.equal(JSON.stringify(state).includes('PRIVATE_EXAMPLE'), false);
      assert.equal((await b.post({ revision: state.revision, worker: 'codex', confirm: true })).status, 403);
      assert.equal((await b.roles()).worker, !!options.BRIEFBOARD_WORKER_CMD);
    } finally { await b.stop(); }
  }
});

test('project binaries and unreadable saved settings cannot select an executable or disclose its contents', async t => {
  const f = await example(t);
  const local = path.join(f.project, 'cli');
  fs.mkdirSync(local);
  fs.writeFileSync(path.join(local, 'codex' + f.suffix), '', { mode: 0o700 });
  const b = await f.launch({ PATH: local + path.delimiter + f.bin + path.delimiter + process.env.PATH });
  try {
    await f.commit();
    const state = await b.get();
    const command = { revision: state.revision, worker: 'codex', confirm: true };
    assert.equal((await b.post(command)).status, 200);
    const dir = path.join(f.home, 'agents');
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(settings.entries[0].file, path.join(f.bin, 'codex' + f.suffix));
    const previous = await b.get();
    settings.entries[0].choice = 'codex PRIVATE_EXAMPLE';
    fs.writeFileSync(file, JSON.stringify(settings));
    const broken = await b.get();
    assert.equal(broken.invalid, true);
    assert.equal(broken.editable, false);
    assert.equal(JSON.stringify(broken).includes('PRIVATE_EXAMPLE'), false);
    assert.equal((await b.post({ ...command, revision: previous.revision })).status, 409);
    assert.equal((await b.post({ ...command, revision: broken.revision })).status, 403);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(settings));
    assert.equal((await b.post({ revision: broken.revision, disable: true, confirm: true })).status, 200);
    assert.equal((await b.roles()).worker, false);
  } finally { await b.stop(); }
});
