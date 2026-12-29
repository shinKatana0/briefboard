'use strict';

require('./helpers/env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { waitFor, SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeTree } = require('./helpers/rm.js');
const { startBoard } = require('./helpers/board.js');
const { fetch } = require('./helpers/bounded.js');
const insights = require('../server/insights.js');
const { summarizeInsights } = require('../server/insights-metrics.js');
const { createSessionRunner } = require('../server/sessions.js');

const execute = promisify(execFile);
const taskCli = path.resolve(__dirname, '../tools/task.mjs');
const modulePath = require.resolve('../server/insights.js');
const at = '2026-04-03T12:26:40.000Z';

function fixture(t) {
  const root = tempDir('briefboard-insights-test-');
  const home = path.join(root, 'owner');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'doc'), { recursive: true });
  t.after(() => removeTree(root));
  return { root, home, project };
}

function task(f, ...args) {
  return execute(process.execPath, [taskCli, ...args], {
    env: { ...process.env, BRIEFBOARD_HOME: f.home, AGENTBOARD_ROOT: f.project },
    timeout: SPAWN_WAIT_BUDGET_MS,
  });
}

function sample(sourceRecordId, payload = { status: 'done' }) {
  return {
    eventType: 'task_snapshot', occurredAt: at, taskId: 'T-0002', source: 'historical',
    sourceRecordId, payload,
  };
}

test('explicitly enrolled CLI and managed Node worker produce private structured observations', async (t) => {
  const f = fixture(t);
  const addedBeforeEnrollment = await task(f, 'add', '--type', 'feature', '--title', 'PRE-ENROLLMENT');
  assert.equal(fs.existsSync(insights.dataRoot(f.home)), false);
  const { projectId } = JSON.parse((await task(f, 'insights', 'enable')).stdout);
  t.mock.method(process, 'emitWarning', () => {});
  const savedHome = process.env.BRIEFBOARD_HOME;
  process.env.BRIEFBOARD_HOME = f.home;
  t.after(() => {
    if (savedHome === undefined) delete process.env.BRIEFBOARD_HOME;
    else process.env.BRIEFBOARD_HOME = savedHome;
  });

  const added = await task(f, 'add', '--type', 'feature', '--title', 'PRIVATE_TITLE', '--desc', 'PRIVATE_DESCRIPTION');
  const taskId = added.stdout.trim();
  await task(f, 'status', taskId, 'open');
  await task(f, 'brief', taskId, 'synthetic-insights-test');
  await task(f, 'status', taskId, 'ready');
  await task(f, 'status', taskId, 'ready');
  await task(f, 'status', taskId, 'in_progress');
  const runner = createSessionRunner({
    project: f.project,
    workerCommand: '"' + process.execPath + '" -e "console.log(\'PRIVATE_WORKER_OUTPUT\')"',
  });
  try {
    const result = await runner.startSession(taskId, { kind: 'worker' });
    assert.equal(result.started, true, JSON.stringify(result));
    const found = await waitFor(async () => {
      const read = await insights.readInsights({ home: f.home, projectId });
      return read.events.some((item) => item.eventType === 'run_finished') && read.events;
    }, SPAWN_WAIT_BUDGET_MS, 'published managed session exit');
    assert.deepEqual(new Set(found.map((item) => item.eventType)), new Set([
      'task_created', 'task_status_changed', 'task_briefed', 'task_ready',
      'run_started', 'run_attributed', 'run_finished',
    ]));
    assert.equal(found.length, 8);
    assert.ok(found.every((item) => item.taskId === taskId && item.source === 'live'));
    assert.notEqual(taskId, addedBeforeEnrollment.stdout.trim());
    const [start] = found.filter((item) => item.eventType === 'run_started');
    const [end] = found.filter((item) => item.eventType === 'run_finished');
    assert.equal(start.runId, end.runId);
    assert.deepEqual(end.payload, { kind: 'worker', exitCode: 0, signalled: false });
    assert.ok(found.some((item) => item.eventType === 'task_status_changed' &&
      item.payload.fromStatus === 'ready' && item.payload.toStatus === 'in_progress'));
    assert.doesNotMatch(JSON.stringify(found), /PRIVATE_|synthetic-insights-test/);
    const fresh = JSON.parse((await task(f, 'insights', 'status')).stdout);
    assert.equal(fresh.health.records, 8);
    assert.equal(fresh.health.malformed, 0);
    assert.equal(fresh.projectId, projectId);
  } finally {
    await runner.shutdown();
  }
});

test('refused HTTP dispatch observes both committed status edges without inventing execution or readiness', async (t) => {
  const f = fixture(t);
  const added = await task(f, 'add', '--type', 'feature', '--title', 'Synthetic refusal');
  const taskId = added.stdout.trim();
  await task(f, 'status', taskId, 'open');
  await task(f, 'brief', taskId, 'synthetic-refusal');
  await task(f, 'status', taskId, 'ready');
  await insights.enrollInsights(f.project, { home: f.home });

  const board = await startBoard(f.project, {
    BRIEFBOARD_HOME: f.home,
    BRIEFBOARD_WORKER_CMD: '"' + process.execPath + '" -e "process.exit(0)"',
  });
  try {
    const response = await fetch(board.baseUrl + '/api/task/' + taskId + '/start', {
      method: 'POST',
      signal: AbortSignal.timeout(SPAWN_WAIT_BUDGET_MS),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.session, 'not-a-repo');
    assert.equal(result.rolledBack, true);
    assert.equal(result.status, 'ready');
    const events = await waitFor(async () => {
      const observed = (await insights.readInsights({ home: f.home })).events;
      return observed.length >= 2 && observed;
    }, SPAWN_WAIT_BUDGET_MS, 'both rolled-back status writes');
    assert.equal(events.length, 2);
    assert.ok(events.every((event) => event.taskId === taskId && event.eventType === 'task_status_changed'));
    assert.deepEqual(new Set(events.map(({ payload }) => payload.fromStatus + '→' + payload.toStatus)),
      new Set(['ready→in_progress', 'in_progress→ready']));
  } finally {
    await board.stop();
    await board.drained();
  }
});

test('managed delivery observes review, recorded approval and branch reachability without claiming actual integration', async (t) => {
  const f = fixture(t);
  const { projectId } = await insights.enrollInsights(f.project, { home: f.home });
  const taskId = (await task(f, 'add', '--type', 'feature', '--title', 'PRIVATE_DELIVERY')).stdout.trim();
  await task(f, 'status', taskId, 'open');
  const brief = (await task(f, 'brief', taskId, 'synthetic-delivery')).stdout.trim();
  fs.writeFileSync(brief, '# Synthetic delivery\n\n## Acceptance criteria\n- [ ] The synthetic artifact exists.\n');
  await task(f, 'status', taskId, 'ready');
  fs.writeFileSync(path.join(f.project, '.gitignore'), '.briefboard/\n');
  const git = (cwd, ...args) => execute('git', args, { cwd, timeout: SPAWN_WAIT_BUDGET_MS });
  await git(f.project, 'init', '-b', 'main');
  await git(f.project, 'config', 'user.name', 'BriefBoard synthetic test');
  await git(f.project, 'config', 'user.email', 'test@briefboard.invalid');
  await git(f.project, 'config', 'commit.gpgsign', 'false');
  await git(f.project, 'config', 'core.hooksPath', '.fixture-disabled-hooks');
  await git(f.project, 'add', '.gitignore', 'doc');
  await git(f.project, 'commit', '-m', 'Synthetic initial commit');
  let board = await startBoard(f.project, {
    BRIEFBOARD_HOME: f.home,
    BRIEFBOARD_WORKER_CMD: '"' + process.execPath + '" -e "require(\'node:fs\').writeFileSync(\'artifact.txt\', \'PRIVATE_ARTIFACT\')"',
    BRIEFBOARD_REVIEW_CMD: '"' + process.execPath + '" -e "process.exit(0)"',
    BRIEFBOARD_INSIGHTS_ATTRIBUTION: JSON.stringify([
      { profile: '', role: 'worker', harness: 'codex', provider: 'openai', model: 'gpt-5.4' },
      { profile: '', role: 'reviewer', harness: 'claude-code', provider: 'moonshot', model: 'kimi-k2.5' },
    ]),
  });
  const post = (route, id = taskId) => fetch(board.baseUrl + '/api/task/' + id + '/' + route, {
    method: 'POST', signal: AbortSignal.timeout(SPAWN_WAIT_BUDGET_MS),
  });
  const read = async () => (await insights.readInsights({ home: f.home, projectId })).events;
  try {
    assert.equal((await (await post('start')).json()).session, 'started');
    await waitFor(async () => (await read()).some((event) =>
      event.eventType === 'run_finished' && event.payload.kind === 'worker'),
    SPAWN_WAIT_BUDGET_MS, 'authoritative worker exit');
    const worktree = path.join(f.project, '.briefboard', 'worktrees', taskId);
    assert.equal(fs.readFileSync(path.join(worktree, 'artifact.txt'), 'utf8'), 'PRIVATE_ARTIFACT');
    await git(worktree, 'add', 'artifact.txt');
    await git(worktree, 'commit', '-m', 'Synthetic worker change');
    const workerCommit = (await git(worktree, 'rev-parse', 'HEAD')).stdout.trim();
    await task(f, 'status', taskId, 'review');
    assert.equal((await (await post('review')).json()).session, 'started');
    await waitFor(async () => (await read()).some((event) =>
      event.eventType === 'run_finished' && event.payload.kind === 'orchestrator'),
    SPAWN_WAIT_BUDGET_MS, 'authoritative reviewer exit');
    await task(f, 'review-record', taskId, '--criterion', '1', '--verdict', 'satisfied',
      '--reasoning', 'PRIVATE_REVIEW', '--evidence', 'artifact:artifact.txt@' + workerCommit);
    await task(f, 'review-record', taskId, '--json');
    await task(f, 'decision-record', '--subject', 'task:' + taskId, '--actor', 'PRIVATE_ACTOR',
      '--type', 'approve', '--reason', 'PRIVATE_DECISION');
    assert.equal((await post('done')).status, 409);
    assert.ok(!(await read()).some((event) => event.eventType === 'integration_reachability_observed'));
    await git(f.project, 'merge', '--no-ff', '-m', 'Synthetic integration', 'task/' + taskId);
    const accepted = await post('done');
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).mergeCheck, 'merged');
    assert.equal((await post('done')).status, 409);
    const events = await waitFor(async () => {
      const observed = await read();
      return observed.some((event) => event.eventType === 'integration_reachability_observed') && observed;
    }, SPAWN_WAIT_BUDGET_MS, 'committed checked branch reachability');
    assert.equal(events.filter((event) => event.eventType === 'task_completed').length, 1);
    assert.deepEqual(events.filter((event) => event.eventType === 'integration_reachability_observed').map((event) => event.payload),
      [{ verification: 'task-branch-reachable' }]);
    assert.deepEqual(events.filter((event) => event.eventType === 'review_requested').map((event) => event.payload),
      [{ dispatch: 'started' }]);
    assert.deepEqual(events.filter((event) => event.eventType === 'run_attributed').map((event) => event.payload), [
      { role: 'worker', taskType: 'feature', harness: 'codex', provider: 'openai', model: 'gpt-5.4', provenance: 'owner-declared' },
      { role: 'reviewer', taskType: 'feature', harness: 'claude-code', provider: 'moonshot', model: 'kimi-k2.5', provenance: 'owner-declared' },
    ]);
    assert.deepEqual(events.filter((event) => event.eventType === 'review_criterion_recorded').map((event) => event.payload),
      [{ reviewRecord: 1, criterion: 1, verdict: 'satisfied', evidenceReferences: 1 }]);
    assert.equal(events.filter((event) => event.eventType === 'approval_granted').length, 1);
    assert.ok(!events.some((event) => event.eventType === 'review_passed'));
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|artifact\.txt/);
    assert.ok(!JSON.stringify(events).includes(workerCommit));
    assert.equal(new Set(events.map((event) => event.eventId)).size, events.length);
    const fresh = JSON.parse((await task(f, 'insights', 'status')).stdout);
    assert.equal(fresh.health.records, events.length);
    assert.equal(fresh.health.malformed, 0);
    await board.stop();
    await board.drained();
    board = await startBoard(f.project, { BRIEFBOARD_HOME: f.home });
    assert.deepEqual((await read()).map((event) => event.eventId), events.map((event) => event.eventId));

    const emptyId = (await task(f, 'add', '--type', 'feature', '--title', 'Synthetic empty branch')).stdout.trim();
    await task(f, 'status', emptyId, 'review', '--force');
    const before = (await git(f.project, 'rev-parse', 'HEAD')).stdout.trim();
    await git(f.project, 'branch', 'task/' + emptyId);
    assert.equal((await git(f.project, 'rev-parse', 'task/' + emptyId)).stdout.trim(), before);
    const emptyAccept = await post('done', emptyId);
    assert.equal(emptyAccept.status, 200);
    assert.equal((await emptyAccept.json()).mergeCheck, 'merged');
    assert.equal((await git(f.project, 'rev-parse', 'HEAD')).stdout.trim(), before);
    const afterEmpty = await waitFor(async () => {
      const observed = await read();
      return observed.some((event) => event.taskId === emptyId &&
        event.eventType === 'integration_reachability_observed') && observed;
    }, SPAWN_WAIT_BUDGET_MS, 'accepted no-op branch reachability');
    assert.ok(!afterEmpty.some((event) => event.eventType === 'integration_completed'));
    const metrics = summarizeInsights(afterEmpty).portfolio.delivery;
    assert.equal(metrics.integrationReachabilityObserved, 2);
    assert.equal(metrics.integrated, null);
  } finally {
    await board.stop();
    await board.drained();
  }
});

test('concurrent producers publish one immutable observation and opt-out preserves identity', async (t) => {
  const f = fixture(t);
  const { projectId } = await insights.enrollInsights(f.project, { home: f.home });
  const alias = path.join(f.root, 'second-checkout');
  fs.mkdirSync(alias);
  assert.deepEqual(await insights.enrollInsights(alias, { home: f.home, projectId }), { projectId });
  assert.deepEqual(await insights.listInsightsProjects({ home: f.home }), [{ projectId }]);
  const worker = `
    const { ingestInsights } = require(process.argv[1]);
    ingestInsights(process.argv[2], [JSON.parse(process.argv[4])], {home: process.argv[3]})
      .then((r) => console.log(JSON.stringify(r)), (e) => {console.error(e); process.exitCode = 1});
  `;
  const input = sample('PRIVATE_SOURCE_TEXT', { status: 'done', secret: 'PRIVATE_PAYLOAD' });
  const processes = await Promise.all(Array.from({ length: 4 }, () =>
    execute(process.execPath, ['-e', worker, modulePath, projectId, f.home, JSON.stringify(input)],
      { timeout: SPAWN_WAIT_BUDGET_MS })));
  const counts = processes.map(({ stdout }) => JSON.parse(stdout));
  assert.equal(counts.reduce((sum, count) => sum + count.inserted, 0), 1);
  assert.equal(counts.reduce((sum, count) => sum + count.duplicates, 0), 3);
  const { events, health } = await insights.readInsights({ home: f.home });
  assert.equal(events.length, 1);
  assert.equal(health.records, 1);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
  assert.deepEqual(await insights.ingestInsights(projectId, [{
    ...input, occurredAt: '2026-05-03T12:26:40.000Z',
  }], { home: f.home }), { inserted: 0, duplicates: 1, dropped: 0 });
  assert.equal((await insights.readInsights({ home: f.home })).events[0].occurredAt, at);
  assert.equal(await insights.disableInsights(f.project, { home: f.home }), true);
  assert.equal(await insights.getEnrollment(f.project, { home: f.home }), null);
  assert.deepEqual(await insights.getEnrollment(alias, { home: f.home }), { projectId });
  assert.deepEqual(await insights.enrollInsights(f.project, { home: f.home }), { projectId });
});

test('partial and malformed files stay unavailable; retention touches only valid owned records', async (t) => {
  const f = fixture(t);
  const { projectId } = await insights.enrollInsights(f.project, { home: f.home });
  await insights.ingestInsights(projectId, [sample('old')], { home: f.home });
  const [{ eventId }] = (await insights.readInsights({ home: f.home })).events;
  const root = insights.dataRoot(f.home);
  const dir = path.join(root, 'events', eventId.slice(0, 2));
  const published = path.join(dir, eventId + '.json');
  const record = JSON.parse(fs.readFileSync(published, 'utf8'));
  fs.writeFileSync(published, JSON.stringify({ ...record, observedAt: at }), 'utf8');
  const bogus = path.join(dir, eventId.slice(0, 2) + '0'.repeat(62) + '.json');
  fs.writeFileSync(bogus, '{"truncated"', 'utf8');
  fs.writeFileSync(path.join(dir, '.' + randomUUID() + '.stage'), '{"staged"', 'utf8');
  fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'safe', 'utf8');
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify({ retentionDays: 1, maxBytes: 1024 ** 2 }), 'utf8');
  const before = await insights.readInsights({ home: f.home });
  assert.equal(before.events.length, 1);
  assert.equal(before.health.malformed, 1);
  assert.equal(before.health.uncommitted, 1);
  assert.equal((await insights.pruneInsights({ home: f.home })).removed, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'unrelated.txt'), 'utf8'), 'safe');
  assert.equal(fs.existsSync(bogus), true);
});

test('invalid timestamps and spent storage budget report dropped coverage', async (t) => {
  const f = fixture(t);
  const { projectId } = await insights.enrollInsights(f.project, { home: f.home });
  const root = insights.dataRoot(f.home);
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify({ retentionDays: 365, maxBytes: 1024 ** 2 }), 'utf8');
  const sha = (v) => createHash('sha256').update(v).digest('hex');
  const shard = (id) => sha([projectId, 'historical', 'task_snapshot', sha(id)].join('\0')).slice(0, 2);
  const first = 'budget-0';
  let next;
  for (let i = 1; i <= 4096; i++) {
    const id = 'budget-' + i;
    if (shard(id) === shard(first)) {
      next = id;
      break;
    }
  }
  assert.ok(next, 'a second source identity maps into the fixture shard');
  assert.deepEqual(await insights.ingestInsights(projectId, [
    sample(first), sample(next), { ...sample('bad-time'), occurredAt: '2026-02-30T11:11:11.000Z' },
  ], { home: f.home }), { inserted: 1, duplicates: 0, dropped: 2 });
  const read = await insights.readInsights({ home: f.home });
  assert.equal(read.events.length, 1);
  assert.equal(read.health.lastError, 'invalid-event');
});

test('an unavailable collector cannot change an authoritative CLI write', async (t) => {
  const f = fixture(t);
  await task(f, 'insights', 'enable');
  fs.writeFileSync(path.join(insights.dataRoot(f.home), 'events'), 'not a directory', 'utf8');
  const added = await task(f, 'add', '--type', 'feature', '--title', 'COLLECTOR_FAILURE_CONTROL');
  assert.match(added.stdout.trim(), /^T-\d+$/);
  assert.match(added.stderr, /Insights collection incomplete/);
  assert.match(JSON.parse((await task(f, 'show', added.stdout.trim())).stdout).title, /COLLECTOR_FAILURE_CONTROL/);
});

test('a linked data-home ancestor is rejected before creating anything beneath it', async (t) => {
  const f = fixture(t);
  const target = path.join(f.root, 'protected');
  const alias = path.join(f.root, 'alias');
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedHome = path.join(alias, 'nested');
  await assert.rejects(insights.enrollInsights(f.project, { home: linkedHome }), /unsafe-data-directory/);
  assert.deepEqual(fs.readdirSync(target), []);
});
