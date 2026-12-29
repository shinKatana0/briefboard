'use strict';

require('./helpers/env.js');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./helpers/tmp');
const { startBoard } = require('./helpers/board');
const { fetch } = require('./helpers/bounded.js');
const { loadUiScript, createSandbox, runInSandbox } = require('./helpers/ui-harness');
const { enrollInsights, ingestInsights, readInsights } = require('../server/insights');
const { observerSetup } = require('../server/observer-setup');

it('offers a choice on empty boards, remembers dismissal and can reopen setup', () => {
  for (const language of ['en', 'ru', 'ja']) {
    const sandbox = createSandbox({ storage: { lang: language } });
    const node = id => sandbox.document.getElementById('welcome-' + id);
    runInSandbox(loadUiScript(), sandbox, "runningVersion = '1.2.3'; renderBoardNote();");
    const panel = sandbox.document.getElementById('welcome');
    assert.equal(panel.hidden, false);
    assert.match(node('title').textContent, /BriefBoard 1\.2\.3/);
    for (const option of ['tasks', 'agents', 'insights']) assert.ok(node(option + '-hint').textContent);
    node('skip').click();
    assert.equal(panel.hidden, true);
    assert.equal(sandbox.localStorage.getItem('briefboard.setup.dismissed'), '1');
    node('toggle').click();
    assert.equal(panel.hidden, false);
    let opened = false;
    sandbox.window = { openAgentCenter() { opened = true; } };
    node('agents').click();
    assert.equal(opened, true);
    assert.equal(panel.hidden, true);
  }
  for (const [storage, tasks] of [[{}, '[{}]'], [{ 'briefboard.setup.dismissed': '1' }, '[]']]) {
    const sandbox = createSandbox({ storage });
    runInSandbox(loadUiScript(), sandbox, 'tasks = ' + tasks + '; renderBoardNote();');
    assert.equal(sandbox.document.getElementById('welcome').hidden, true);
  }
});

function hooksFixture(home) {
  fs.mkdirSync(path.join(home, '.codex'));
  const file = path.join(home, '.codex', 'hooks.json');
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '../doc/examples/insights-codex-hooks.json'), 'utf8')).hooks;
  fs.writeFileSync(file, JSON.stringify({ hooks }));
  return { file, hooks };
}

it('checks only standard hook entries, distinguishes platforms and skips linked or oversized files', () => {
  const home = fs.realpathSync(tempDir('hook-check-'));
  assert.equal(observerSetup(home), 'missing');
  const { file, hooks } = hooksFixture(home);
  assert.equal(observerSetup(home, 'win32'), 'both');
  assert.equal(observerSetup(home, 'linux'), 'both');
  delete hooks.SessionEnd[0].hooks[0].commandWindows;
  fs.writeFileSync(file, JSON.stringify({ hooks }));
  assert.equal(observerSetup(home, 'win32'), 'partial');
  assert.equal(observerSetup(home, 'linux'), 'both');
  fs.writeFileSync(file, '{');
  assert.equal(observerSetup(home), 'unknown');
  fs.writeFileSync(file, JSON.stringify({ hooks, padding: 'x'.repeat(65536) }));
  assert.equal(observerSetup(home), 'unknown');
  fs.writeFileSync(file, JSON.stringify({ hooks }));
  fs.linkSync(file, path.join(home, 'copy'));
  assert.equal(observerSetup(home), 'unknown');
});

it('limits diagnostics to local explicit setup and shows actual receipt times without leaking hook contents', async () => {
  const project = tempDir('welcome-project-');
  const home = fs.realpathSync(tempDir('welcome-profile-'));
  hooksFixture(home);
  const { projectId } = await enrollInsights(project, { home });
  await ingestInsights(projectId, [{
    eventType: 'observer_session_started', source: 'observer', sourceRecordId: 'example',
    occurredAt: new Date().toISOString(), payload: { adapter: 'codex-hook' },
  }], { home });
  const { events } = await readInsights({ home });
  assert.equal(events.length, 1);
  const profile = { USERPROFILE: home, HOME: home, BRIEFBOARD_HOME: home };
  const headers = { 'X-BriefBoard-Check': 'codex' };
  const board = await startBoard(project, { ...profile, BRIEFBOARD_SETUP_UI: '1' });
  try {
    const api = board.baseUrl + '/api/observer-setup';
    assert.equal((await fetch(api)).status, 403);
    assert.equal((await fetch(api, { headers: { ...headers, via: 'proxy' } })).status, 403);
    assert.deepEqual(await (await fetch(api, { headers })).json(), { status: 'both' });
    const snapshot = await fetch(board.baseUrl + '/api/board');
    assert.equal(snapshot.headers.get('x-briefboard-version'), require('../package.json').version);
    const data = await (await fetch(board.baseUrl + '/api/insights?days=30')).json();
    assert.deepEqual(data.sourceActivity, { observer: events[0].observedAt, live: null, declared: [] });
  } finally { await board.stop(); }
  const ordinary = await startBoard(project, { ...profile, BRIEFBOARD_SETUP_UI: '' });
  try {
    assert.equal((await fetch(ordinary.baseUrl + '/api/observer-setup', { headers })).status, 403);
  } finally { await ordinary.stop(); }
});
