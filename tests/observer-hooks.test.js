'use strict';

require('./helpers/env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait');
const { tempDir } = require('./helpers/tmp');
const { configure } = require('../server/observer-hooks');
const { observerSetup } = require('../server/observer-setup');
const windows = process.platform === 'win32';

function fixture(prefix = 'observer-') {
  const home = fs.realpathSync(tempDir(prefix));
  const app = path.join(home, 'node_modules', 'briefboard');
  fs.mkdirSync(path.join(app, 'bin'), { recursive: true });
  for (const leaf of ['briefboard-init.mjs', 'insights-codex-hook.cmd']) {
    fs.copyFileSync(path.join(__dirname, '../bin', leaf), path.join(app, 'bin', leaf));
  }
  function call(tool, action, replace) { return configure(home, app, tool, action, replace); }
  return { home, app, call };
}

test('Claude setup preserves unrelated settings, hooks and large numbers across install, repair and removal', () => {
  const { home, app, call } = fixture('hook space 船-');
  const folder = path.join(home, '.claude');
  const file = path.join(folder, 'settings.json');
  assert.equal(call('claude', 'status').state, 'missing');
  assert.equal(call('claude', 'remove').changed, false);
  assert.equal(fs.existsSync(folder), false);
  fs.mkdirSync(folder);
  const external = { hooks: [{ type: 'command', command: 'my-other-tool' }] };
  const existing = { hooks: { SessionStart: [external], Other: [external] }, test: 'comma, braces}{ "quoted"' };
  const text = JSON.stringify(existing).replace('{"hooks"', '{"precise":123456789012345678901,"hooks"');
  fs.writeFileSync(file, '\uFEFF' + text);
  const read = () => fs.readFileSync(file, 'utf8').slice(1);
  assert.equal(call('claude', 'install').state, 'configured');
  const installed = read();
  assert.ok(installed.includes('123456789012345678901'));
  assert.equal(call('claude', 'install').changed, false);
  assert.equal(call('claude', 'status').changed, false);
  assert.equal(read(), installed);
  const updated = JSON.parse(installed);
  assert.deepEqual(updated.hooks.SessionStart[0], external);
  assert.deepEqual(updated.hooks.SessionEnd[0].hooks[0], {
    type: 'command', command: process.execPath, args: [path.join(app, 'bin', 'briefboard-init.mjs'), 'insights', 'claude-hook'], timeout: 3,
  });
  fs.writeFileSync(file, '\uFEFF' + installed.replace(
    JSON.stringify(updated.hooks.SessionEnd) + '}', '[]}'));
  assert.equal(call('claude', 'status').state, 'partial');
  assert.equal(call('claude', 'install').state, 'configured');
  assert.equal(call('claude', 'remove').state, 'missing');
  assert.equal(call('claude', 'remove').changed, false);
  assert.deepEqual(JSON.parse(read()).hooks.SessionStart, [external]);
  assert.deepEqual(JSON.parse(read()).hooks.Other, [external]);
  assert.equal(fs.existsSync(path.join(home, '.briefboard')), false);
});

test('Kimi modifies only its own marked command tables and refuses manual edits', () => {
  const { home, app, call } = fixture('kimi space 船-');
  const file = path.join(home, '.kimi-code', 'config.toml');
  fs.mkdirSync(path.dirname(file));
  const other = 'profile = "example"\r\n[[hooks]]\r\nevent = "SessionStart"\r\ncommand = "another-tool"\r\n';
  fs.writeFileSync(file, other);
  assert.equal(call('kimi', 'install').state, 'configured');
  const installed = fs.readFileSync(file, 'utf8');
  assert.equal(installed.split('[[hooks]]').length, 4);
  assert.ok(installed.includes(JSON.stringify('"' + process.execPath + '" "' + path.join(app, 'bin', 'briefboard-init.mjs') + '" insights kimi-hook')));
  assert.equal(call('kimi', 'install').changed, false);
  assert.equal(call('kimi', 'status').state, 'configured');
  fs.writeFileSync(file, installed.replace('timeout = 3', 'timeout = 4'));
  assert.throws(() => call('kimi', 'remove'));
  fs.writeFileSync(file, installed);
  assert.equal(call('kimi', 'remove').state, 'missing');
  assert.equal(call('kimi', 'remove').changed, false);
  assert.equal(fs.readFileSync(file, 'utf8'), other);
  const noEol = 'profile = "example"';
  fs.writeFileSync(file, noEol);
  call('kimi', 'install');
  call('kimi', 'remove');
  assert.equal(fs.readFileSync(file, 'utf8'), noEol);
  call('kimi', 'install');
  fs.appendFileSync(file, '[my-profile]\nmodel = "example"\n');
  call('kimi', 'remove');
  assert.equal(fs.readFileSync(file, 'utf8'), noEol + '\n[my-profile]\nmodel = "example"\n');
});

test('Codex registration includes lifecycle and measured usage and preserves unrelated commands', () => {
  const { home, app, call } = fixture();
  const file = path.join(home, '.codex', 'hooks.json');
  if (windows && (process.execPath.toLowerCase() !== 'c:\\program files\\nodejs\\node.exe' || /[\s()]/.test(app))) {
    assert.throws(() => call('codex', 'install'));
    assert.equal(fs.existsSync(file), false);
    return;
  }
  fs.mkdirSync(path.dirname(file));
  const hooks = windows ? JSON.parse(fs.readFileSync(path.join(__dirname, '../doc/examples/insights-codex-hooks.json'), 'utf8')).hooks : {};
  const other = { hooks: [{ type: 'command', command: 'test-other' }] };
  (hooks.SessionEnd ??= []).push(other);
  const before = JSON.stringify({ hooks });
  fs.writeFileSync(file, before);
  if (windows) {
    assert.equal(call('codex', 'status').state, 'legacy');
    assert.throws(() => call('codex', 'install'), /replace-legacy/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
  assert.equal(call('codex', 'install', windows).state, 'configured');
  assert.equal(observerSetup(home), 'both');
  assert.equal(call('codex', 'install').changed, false);
  const installed = JSON.parse(fs.readFileSync(file, 'utf8')).hooks;
  assert.equal(installed.SessionStart.length, 1);
  assert.equal(installed.SessionEnd.length, 2);
  assert.equal(installed.PostModelRequest.length, 1);
  assert.equal(call('codex', 'remove').state, 'missing');
  assert.equal(call('codex', 'remove').changed, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.SessionEnd, [other]);
});

test('unsupported, ambiguous, concurrent and linked files remain unchanged', () => {
  const { home, app, call } = fixture();
  for (const root of [home, path.join(home, '_npx', 'node_modules', 'briefboard')]) {
    assert.throws(() => configure(home, root, 'claude', 'install'), /persistent/);
  }
  const folder = path.join(home, '.claude');
  const file = path.join(folder, 'settings.json');
  fs.mkdirSync(folder);
  for (const text of ['', '{', '{"hooks":null}', '{"hooks":[]}', '{"hooks":{},"hooks":{}}',
    '{"hooks":{"SessionStart":false}}', 'x'.repeat(65537)]) {
    fs.writeFileSync(file, text);
    assert.throws(() => call('claude', 'install'));
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
  fs.writeFileSync(file, '{}');
  fs.writeFileSync(file + '.briefboard-lock', '');
  assert.throws(() => call('claude', 'install'));
  fs.unlinkSync(file + '.briefboard-lock');
  fs.linkSync(file, file + '.link');
  assert.throws(() => call('claude', 'install'));
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
  fs.symlinkSync(app, path.join(home, '.kimi-code'), 'junction');
  assert.throws(() => call('kimi', 'install'));
  assert.equal(fs.existsSync(path.join(app, 'config.toml')), false);
});

test('the installed CLI emits configuration state without settings or private paths', async () => {
  const { home, app } = fixture();
  const cli = path.join(app, 'bin', 'briefboard-init.mjs');
  const env = { ...process.env, HOME: home, USERPROFILE: home, BRIEFBOARD_HOME: path.join(home, 'data') };
  for (const folder of ['server', 'bin']) {
    fs.cpSync(path.join(__dirname, '..', folder), path.join(app, folder), { recursive: true });
  }
  fs.copyFileSync(path.join(__dirname, '../package.json'), path.join(app, 'package.json'));
  const invoke = (...args) => exec(process.execPath, [cli, 'insights', 'hooks', ...args], {
    cwd: home, env, timeout: SPAWN_WAIT_BUDGET_MS,
  });
  for (const tool of ['claude', 'kimi']) {
    for (const action of ['install', 'status', 'remove']) {
      const result = await invoke(action, tool);
      assert.equal(result.stderr, '');
      assert.equal(JSON.parse(result.stdout).state, action === 'remove' ? 'missing' : 'configured');
      assert.ok(!result.stdout.includes(path.basename(home)));
    }
  }
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"private-example":');
  await assert.rejects(invoke('install', 'claude'), error => !error.stderr.includes('private-example'));
  await assert.rejects(invoke('install', 'unknown'));
  assert.equal(fs.existsSync(path.join(home, 'data', 'insights-v1')), false);
});
