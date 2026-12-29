'use strict';

require('./helpers/env.js');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('./helpers/tmp.js');
const { parseCommandTemplate } = require('../server/sessions');

const cli = path.resolve(__dirname, '../bin/briefboard-init.mjs');
const suffix = process.platform === 'win32' ? '.exe' : '';

function setup() {
  const base = tempDir('agents');
  const project = path.join(base, 'demo café');
  const bin = path.join(base, 'cli tools');
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(bin);
  for (const name of ['git', 'codex', 'claude', 'kimi']) {
    fs.writeFileSync(path.join(bin, name + suffix), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  }
  // Serve uses a legacy project copy here. Capture exactly the environment a
  // server sees, without a listener or a process capable of making model calls.
  fs.mkdirSync(path.join(project, 'server'));
  fs.writeFileSync(path.join(project, 'server/server.js'), [
    'const { BRIEFBOARD_WORKER_CMD, BRIEFBOARD_REVIEW_CMD, BRIEFBOARD_INSIGHTS_ATTRIBUTION } = process.env;',
    'console.log(JSON.stringify({ worker: BRIEFBOARD_WORKER_CMD, reviewer: BRIEFBOARD_REVIEW_CMD, labels: BRIEFBOARD_INSIGHTS_ATTRIBUTION }));',
  ].join('\n'));
  const env = { ...process.env, BRIEFBOARD_HOME: home };
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'PATH') delete env[name];
  env.PATH = bin;
  function run(args, ok = true, overrides = {}) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: project, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, ok ? 0 : 1, result.stdout + result.stderr);
    return ok ? result.stdout : result.stderr;
  }
  function serve(...args) {
    return JSON.parse(run(['serve', ...args]).trim().split('\n').pop());
  }
  return { bin, home, run, serve, project };
}

it('discovers and previews without writing, enables saved roles only on explicit serve --agents', () => {
  const { bin, home, run, serve } = setup();
  const roles = ['agents', '--worker', 'kimi:moonshot', '--reviewer', 'claude:moonshot'];
  const list = run(['agents']);
  for (const tool of ['git', 'codex', 'claude', 'kimi']) assert.ok(list.includes(tool + '  detected'));
  assert.match(list, /Authentication.*unverified/);
  assert.match(run(roles), /Preview only/);
  assert.ok(!fs.existsSync(home));
  run([...roles, '--save']);
  assert.match(run(['agents']), /worker kimi:moonshot/);
  assert.deepEqual(serve(), {});
  const { worker, reviewer, labels } = serve('--agents');
  for (const [command, name] of [[worker, 'kimi'], [reviewer, 'claude']]) {
    const args = parseCommandTemplate(command);
    assert.equal(args.length, 3);
    assert.deepEqual(args.slice(0, 2), [path.join(bin, name + suffix), '-p']);
    assert.match(args[2], /\{id\}/);
  }
  assert.deepEqual(JSON.parse(labels), [
    { profile: '', role: 'worker', harness: 'kimi-cli', provider: 'moonshot' },
    { profile: '', role: 'reviewer', harness: 'claude-code', provider: 'moonshot' },
  ]);
  const change = ['agents', '--worker', 'codex', '--save'];
  assert.match(run(change, false), /Already configured/);
  assert.equal(serve('--agents').worker, worker);
  run([...change, '--replace']);
  const next = serve('--agents');
  assert.equal(next.reviewer, undefined);
  assert.equal(parseCommandTemplate(next.worker)[1], 'exec');
  assert.deepEqual(JSON.parse(next.labels), [{ profile: '', role: 'worker', harness: 'codex', provider: null }]);
});

it('refuses custom environment collisions, malformed presets, changed executable paths and cross-project reuse', () => {
  const { home, run, project, bin } = setup();
  const serve = ['serve', '--agents'];
  assert.match(run(serve, false), /No saved roles/);
  assert.match(run(['agents', '--worker', 'codex extra', '--save'], false), /Use codex/);
  assert.match(run(['agents', '--reviewer', 'claude'], false, { PATH: project }), /Install claude/);
  run(['agents', '--worker', 'codex:openai', '--save']);
  assert.match(run(serve, false, { AGENTBOARD_ROOT: home }), /No saved roles/);
  for (const key of ['BRIEFBOARD_PROFILES', 'BRIEFBOARD_WORKER_CMD', 'BRIEFBOARD_INSIGHTS_ATTRIBUTION']) {
    assert.match(run(serve, false, { [key]: 'custom' }), /Existing agent environment/);
  }
  const other = path.join(home, 'elsewhere');
  fs.cpSync(bin, other, { recursive: true });
  assert.match(run(serve, false, { PATH: other }), /location changed/);
  const preset = path.join(home, 'agents', fs.readdirSync(path.join(home, 'agents'))[0]);
  const data = JSON.parse(fs.readFileSync(preset, 'utf8'));
  data.entries[0].choice = 'codex --other';
  fs.writeFileSync(preset, JSON.stringify(data));
  assert.match(run(serve, false), /Use codex/);
});
