'use strict';

require('./helpers/env.js');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { it } = require('node:test');

const { tempDir } = require('./helpers/tmp');
const { startBoard } = require('./helpers/board');
const { fetch } = require('./helpers/bounded.js');
const { importInsightsHistory, historyStamp } = require('../server/insights-history');
const { enrollInsights, readInsights } = require('../server/insights');

function historyFixture() {
  const project = tempDir('insights-source-');
  const home = tempDir('insights-owner-');
  const now = Date.now();
  const created = new Date(now - 60_000).toISOString().slice(0, 19).replace('T', ' ');
  const ledger = [
    '## T-0001 · Major · Private fixture title',
    '- status: done',
    '- created: ' + created,
    '',
    'Private fixture description',
    '',
    '## T-0002 · Major · Current state only',
    '- status: review',
    '- created: unavailable',
    '',
  ].join('\n');
  const run = {
    id: 'T-0001', kind: 'orchestrator', startedAt: new Date(now - 2000).toISOString(),
    endedAt: new Date(now - 1000).toISOString(), status: 'exited', exitCode: 0,
    signal: null, tokens: 9817, tokensPartial: true, logPath: 'private-work.log',
  };
  const signals = {
    ...run, id: 'T-0002', kind: 'worker', exitCode: null, signal: 'SIGTERM',
  };
  const registry = JSON.stringify({
    version: 1, sessions: [run], history: [run, signals], dropped: { 'T-0001': 2 },
  });
  const docs = path.join(project, 'doc');
  const sessions = path.join(project, '.briefboard', 'sessions');
  fs.mkdirSync(docs);
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(docs, 'backlog.md'), ledger);
  fs.writeFileSync(path.join(sessions, 'registry.json'), registry);
  return { project, home, docs, sessions, registry, ledger };
}

it('requires explicit provenance for unzoned timestamps and validates the calendar', () => {
  assert.equal(historyStamp('2026-12-01 12:30:00'), null);
  assert.equal(historyStamp('2026-12-01 12:30:00', '+03:00'), '2026-12-01T09:30:00.000Z');
  assert.equal(historyStamp('2026-02-29T12:30:00Z'), null);
  assert.equal(historyStamp('2026-12-01T24:00:00Z'), null);
  assert.equal(historyStamp('2026-12-01T12:30:00+02:00'), '2026-12-01T10:30:00.000Z');
});

it('imports minimized state and native run facts idempotently from an enrolled source', async () => {
  const fixture = historyFixture();
  const { project, home } = fixture;
  await assert.rejects(importInsightsHistory(project, { home }), { code: 'project-not-enrolled' });
  const { projectId } = await enrollInsights(project, { home });
  const plan = await importInsightsHistory(project, { home, utcOffset: '+03:00' });
  assert.equal(plan.projectId, projectId);
  assert.equal(plan.candidates, 7);
  assert.equal(plan.tasks, 2);
  assert.equal(plan.runs, 2);
  assert.equal(plan.completedRunDurations, 2);
  assert.equal(plan.evictedRuns, 2);
  assert.equal(plan.reviewerRuns, 0);
  assert.deepEqual((await readInsights({ home })).events, []);

  const applied = await importInsightsHistory(project, { home, dryRun: false, utcOffset: '+03:00' });
  const repeated = await importInsightsHistory(project, { home, dryRun: false, utcOffset: '+03:00' });
  assert.deepEqual(applied.ingestion, { inserted: 7, duplicates: 0, dropped: 0 });
  assert.deepEqual(repeated.ingestion, { inserted: 0, duplicates: 7, dropped: 0 });
  const observations = (await readInsights({ home, projectId })).events;
  assert.ok(observations.every(event => event.source === 'historical'));
  assert.ok(!observations.some(event => ['task_completed', 'review_passed', 'token_usage_reported'].includes(event.eventType)));
  assert.deepEqual(observations.filter(event => event.eventType === 'task_snapshot').map(event => event.payload.status).sort(), ['done', 'review']);
  assert.equal(observations.find(event => event.eventType === 'run_failed').payload.signalled, true);
  assert.doesNotMatch(JSON.stringify(observations), /Private fixture|private-work|9817/);
  assert.equal(fs.readFileSync(path.join(fixture.docs, 'backlog.md'), 'utf8'), fixture.ledger);
  assert.equal(fs.readFileSync(path.join(fixture.sessions, 'registry.json'), 'utf8'), fixture.registry);
});

it('rejects a linked source directory without reading the destination', async t => {
  const project = tempDir('insights-untrusted-');
  const destination = tempDir('insights-link-destination-');
  const home = tempDir('insights-link-home-');
  fs.writeFileSync(path.join(destination, 'backlog.md'), '## T-0001 · Major · Inaccessible through the approved scope\n- status: ready\n');
  try {
    fs.symlinkSync(destination, path.join(project, 'doc'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['ENOTSUP', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    return t.skip('filesystem cannot create the fixture link');
  }
  await enrollInsights(project, { home });
  const result = await importInsightsHistory(project, { home, dryRun: false });
  assert.equal(result.sources.backlog, 'unsafe-source');
  assert.equal(result.candidates, 0);
  assert.deepEqual((await readInsights({ home })).events, []);
});

it('skips reservations and unverified interrupted history while retaining process-backed runs', async () => {
  const { project, home, sessions, registry } = historyFixture();
  const data = JSON.parse(registry);
  const { startedAt, endedAt, logPath } = data.history[0];
  const claim = {
    id: 'T-0041', kind: 'worker', startedAt, logPath, status: 'running',
    pid: null, claimed: true, exitCode: null, signal: null, endedAt: null,
  };
  data.sessions.push(claim);
  data.history.push({ ...claim, id: 'T-0042' });
  data.history.push({ id: claim.id, kind: claim.kind, startedAt, status: 'interrupted', endedAt });
  data.sessions.push({ id: 'T-0043', kind: 'worker', startedAt, status: 'running', pid: 1234 });
  fs.writeFileSync(path.join(sessions, 'registry.json'), JSON.stringify(data));
  await enrollInsights(project, { home });

  const result = await importInsightsHistory(project, { home, dryRun: false });
  assert.equal(result.skippedClaimRecords, 2);
  assert.equal(result.unverifiedRunRecords, 1);
  assert.equal(result.runs, 3);
  assert.equal(result.completedRunDurations, 2);
  const observations = (await readInsights({ home })).events;
  assert.ok(!observations.some(event => event.taskId === 'T-0041' || event.taskId === 'T-0042'));
  assert.deepEqual(observations.filter(event => event.taskId === 'T-0043').map(event => event.eventType), ['run_started']);
  assert.ok(observations.some(event => event.taskId === 'T-0001' && event.eventType === 'run_finished'));
});

it('serves local-only Insights reads, task history and redacted downloads on a running board', async () => {
  const { project, home, registry, sessions } = historyFixture();
  const history = JSON.parse(registry);
  const older = Date.now() - 120 * 86_400_000;
  history.history.push({
    ...history.history[0], id: 'T-0044', startedAt: new Date(older).toISOString(), endedAt: new Date(older + 1000).toISOString(),
  });
  fs.writeFileSync(path.join(sessions, 'registry.json'), JSON.stringify(history));
  const { projectId } = await enrollInsights(project, { home });
  const imported = await importInsightsHistory(project, { home, dryRun: false });
  assert.equal(imported.ingestion.inserted, 8);
  const board = await startBoard(project, { BRIEFBOARD_HOME: home });
  try {
    const api = board.baseUrl + '/api/insights';
    const summary = await fetch(api + '?days=30&project=' + projectId);
    assert.equal(summary.status, 200);
    assert.equal(summary.headers.get('cache-control'), 'no-store');
    const data = await summary.json();
    assert.equal(data.currentProject, projectId);
    assert.deepEqual(data.registered, [projectId]);
    assert.equal(data.report.coverage.live, 0);
    assert.equal(data.report.coverage.historical, 6);
    const retained = await fetch(api + '?days=all&project=' + projectId);
    assert.equal(retained.status, 200);
    const total = await retained.json();
    assert.equal(total.report.window.from, null);
    assert.equal(total.report.coverage.historical, 8);

    const task = await fetch(api + '/task?project=' + projectId + '&task=T-0001');
    assert.equal(task.status, 200);
    assert.ok((await task.json()).timeline.some(event => event.eventType === 'run_finished'));
    for (const format of ['json', 'csv']) {
      const exported = await fetch(api + '/export.' + format);
      assert.equal(exported.status, 200);
      assert.match(exported.headers.get('content-disposition'), /attachment/);
      const body = await exported.text();
      assert.ok(body.length > 0);
      if (format === 'csv') assert.match(body.split('\r\n')[0], /collector_truncated/);
      assert.ok(!body.includes(projectId));
      assert.doesNotMatch(body, /T-0001|Private fixture|private-work/);
    }
    assert.equal((await fetch(api + '?days=7&days=90')).status, 400);
    assert.equal((await fetch(api, { method: 'POST' })).status, 405);
    assert.equal((await fetch(api, { headers: { 'X-Forwarded-For': '127.0.0.1' } })).status, 403);
    assert.equal((await fetch(api + '/export.json', { headers: { Origin: 'https://example.test' } })).status, 403);
  } finally {
    await board.stop();
  }
});

it('refuses Insights on a public board bind, including a loopback request', async () => {
  const { project, home } = historyFixture();
  const board = await startBoard(project, { AGENTBOARD_HOST: '0.0.0.0', BRIEFBOARD_HOME: home });
  try {
    assert.equal((await fetch(board.baseUrl + '/api/insights')).status, 403);
    assert.equal((await fetch(board.baseUrl + '/api/board')).status, 200);
  } finally {
    await board.stop();
  }
});
