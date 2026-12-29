'use strict';

require('./helpers/env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { tempDir } = require('./helpers/tmp');
const { startBoard } = require('./helpers/board');
const { fetch } = require('./helpers/bounded.js');
const { SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait');
const { consentView, setSource, allowed, knownRoot } = require('../server/insights-consent');
const { dataRoot, enrollInsights, disableInsights, ingestInsights, readInsights } = require('../server/insights');

const off = { managed: false, codex: false, claude: false, kimi: false };

function fixture() {
  const root = fs.realpathSync(tempDir('briefboard-consent-'));
  const home = path.join(root, 'profile');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'doc'), { recursive: true });
  const run = (cli, ...args) => exec(process.execPath, [path.join(__dirname, '..', cli), ...args], {
    cwd: project, timeout: SPAWN_WAIT_BUDGET_MS,
    env: { ...process.env, BRIEFBOARD_HOME: home, ...(cli === 'tools/task.mjs' ? { AGENTBOARD_ROOT: project } : {}) },
  });
  const command = async (...args) => JSON.parse((await run('bin/briefboard-init.mjs', 'insights', ...args)).stdout);
  return { home, project, command, run };
}

test('local source controls require explicit same-origin choices and reject stale grants', async () => {
  const { project, home } = fixture();
  const board = await startBoard(project, { BRIEFBOARD_HOME: home });
  try {
    const url = board.baseUrl + '/api/insights/consent';
    const post = (body, overrides) => fetch(url, {
      method: 'POST', body: JSON.stringify(body),
      headers: { Origin: board.baseUrl, 'Content-Type': 'application/json',
        'X-BriefBoard-Action': 'insights-consent', ...overrides },
    });
    const initial = await (await fetch(url)).json();
    assert.equal(initial.enrolled, false);
    assert.deepEqual(initial.sources, off);
    const choice = { revision: initial.revision, sources: { ...off, claude: true } };
    for (const headers of [{ Origin: 'https://example.invalid' }, { 'X-Forwarded-For': '127.0.0.1' },
      { 'X-BriefBoard-Action': '' }]) {
      assert.equal((await post(choice, headers)).status, 403);
    }
    assert.equal((await post({ ...choice, project: 'another' })).status, 409);
    assert.equal((await post({ ...choice, sources: { ...off, claude: 'yes' } })).status, 409);
    assert.equal(fs.existsSync(dataRoot(home)), false);
    const enabled = await (await post(choice)).json();
    assert.deepEqual(enabled.sources, choice.sources);
    const stopped = await (await post({ revision: enabled.revision, sources: off })).json();
    assert.equal(stopped.enrolled, false);
    assert.equal((await post(choice)).status, 409);
    assert.equal(await knownRoot(project, { home }), true);
    assert.equal(await allowed(project, 'claude', { home }), false);
  } finally {
    await board.stop();
  }
});

test('fresh CLI invocations respect separate project and source choices, including managed opt-out', async () => {
  const { project, home, run, command } = fixture();
  const add = title => run('tools/task.mjs', 'add', '--type', 'feature', '--title', title);
  assert.deepEqual((await command('consent')).sources, off);
  await add('Before opt-in');
  assert.equal(fs.existsSync(dataRoot(home)), false);
  await command('consent', '--enable', 'kimi');
  await add('Only direct');
  assert.deepEqual((await readInsights({ home })).events, []);
  await command('consent', '--enable', 'managed');
  await command('consent', '--enable', 'claude');
  await command('consent', '--disable', 'kimi');
  await add('Managed');
  assert.equal((await readInsights({ home })).events.length, 1);
  await command('consent', '--disable', 'managed');
  await add('Do not track');
  assert.equal((await readInsights({ home })).events.length, 1);
  assert.deepEqual((await command('status')).sources, { ...off, claude: true });
  await assert.rejects(command('consent', '--enable', '__proto__'));
  await assert.rejects(command('consent', '--enable', 'kimi', '--disable', 'managed'));
  const other = path.join(project, 'other');
  fs.mkdirSync(other);
  await enrollInsights(other, { home, projectId: (await command('status')).projectEnrollment.projectId });
  assert.deepEqual((await consentView(other, { home })).sources, { ...off, managed: true });
  await command('disable');
  await command('consent', '--enable', 'codex');
  assert.deepEqual((await command('status')).sources, { ...off, codex: true });
});

test('legacy enrollment is managed only, disabled remains off and malformed consent never grants access', async () => {
  const { project, home } = fixture();
  const { projectId } = await enrollInsights(project, { home });
  const directory = path.join(dataRoot(home), 'enrollments');
  const file = path.join(directory, fs.readdirSync(directory)[0]);
  const legacy = { schemaVersion: 1, projectId };
  fs.writeFileSync(file, JSON.stringify(legacy));
  assert.deepEqual((await consentView(project, { home })).sources, { ...off, managed: true });
  await enrollInsights(project, { home });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), legacy);
  await disableInsights(project, { home });
  assert.deepEqual((await consentView(project, { home })).sources, off);
  await setSource(project, 'claude', true, { home });
  assert.equal(await allowed(project, 'claude', { home }), true);
  const scoped = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(scoped.schemaVersion, 2, '0.8.1 would treat a v1 enrollment as a blanket grant');
  assert.equal(scoped.projectId, projectId);
  for (const schemaVersion of [1, 3]) {
    fs.writeFileSync(file, JSON.stringify({ ...scoped, schemaVersion }));
    assert.equal(await allowed(project, 'claude', { home }), false);
    await assert.rejects(enrollInsights(project, { home }), /invalid-consent/);
  }
  fs.writeFileSync(file, JSON.stringify({ ...legacy, sources: { claude: true } }));
  assert.equal(await allowed(project, 'claude', { home }), false);
  assert.equal(await allowed(project, 'managed', { home }), false);
});

test('retention changes never prune immediately and confirmed deletion keeps other projects', async () => {
  const { home, project, command } = fixture();
  const other = path.join(project, 'other');
  fs.mkdirSync(other);
  const { projectId } = await command('enroll');
  const locators = path.join(dataRoot(home), 'enrollments');
  assert.equal(JSON.parse(fs.readFileSync(path.join(locators, fs.readdirSync(locators)[0]), 'utf8')).schemaVersion, 2);
  const second = await enrollInsights(other, { home });
  for (const id of [projectId, second.projectId]) {
    await ingestInsights(id, [{ source: 'historical', sourceRecordId: 'snapshot',
      taskId: 'T-0001', eventType: 'task_snapshot', payload: { status: 'done' },
      occurredAt: '2025-01-01T00:00:00.000Z' }], { home });
  }
  await assert.rejects(command('retention', '--days', '0'));
  assert.equal((await command('retention', '--days', '14')).retentionDays, 14);
  await assert.rejects(command('delete', '--confirm', projectId));
  const alias = path.join(project, 'alias');
  fs.mkdirSync(alias);
  await enrollInsights(alias, { home, projectId });
  await command('disable');
  await assert.rejects(command('delete', '--confirm', projectId));
  await disableInsights(alias, { home });
  await assert.rejects(command('delete', '--confirm', second.projectId));
  await assert.rejects(command('delete'));
  assert.equal((await readInsights({ home })).events.length, 2);
  assert.equal((await command('delete', '--confirm', projectId)).removed, 1);
  assert.equal((await command('delete', '--confirm', projectId)).removed, 0);
  assert.deepEqual((await readInsights({ home })).events.map(e => e.projectId), [second.projectId]);
});
