'use strict';

require('./helpers/env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  summarizeInsights, inspectInsightsTask, exportInsightsJson, exportInsightsCsv, csvCell,
} = require('../server/insights-metrics');

const BASE = Date.UTC(2026, 11, 14);
const stamp = hours => new Date(BASE + hours * 3600000).toISOString();
function fixture() {
  let next = 1;
  return (eventType, hours, fields = {}) => ({
    schemaVersion: 1,
    eventId: 'observation-' + next++,
    projectId: 'portfolio-project-1',
    taskId: 'T-0001',
    source: 'live',
    occurredAt: stamp(hours),
    observedAt: stamp(hours),
    eventType,
    ...fields,
  });
}

test('keeps project-local task IDs distinct, closes no tasks from snapshots, and rejects invalid observations', () => {
  const event = fixture();
  const completed = event('task_completed', 4);
  const history = { projectId: 'portfolio-project-2', source: 'historical' };
  const report = summarizeInsights([
    event('task_created', 0), event('task_started', 1), completed, completed,
    event('task_created', 1, history), event('task_completed', 5, history),
    event('task_snapshot', 3, { ...history, taskId: 'T-0002', payload: { status: 'done' } }),
    event('task_completed', 5, { taskId: 'T-0003', occurredAt: '2026-02-30T12:00:00.000Z' }),
    event('task_completed', 5, { taskId: 'T-0004', occurredAt: null }),
    event('task_added_from_unknown_schema', 5),
    event('task_reopened', 6),
  ], { from: stamp(2), to: stamp(6) });
  assert.equal(report.portfolio.delivery.created, 0);
  assert.equal(report.portfolio.delivery.completed, 2);
  assert.equal(report.portfolio.delivery.reopened, 0);
  assert.deepEqual(report.portfolio.delivery.leadTime, {
    sampleCount: 2, eligible: 2, medianMs: 4 * 3600000, p90Ms: 4 * 3600000, p95Ms: 4 * 3600000,
  });
  assert.equal(report.portfolio.delivery.cycleTime.sampleCount, 1);
  assert.equal(report.portfolio.delivery.cycleTime.eligible, 2);
  assert.equal(report.coverage.duplicateEvents, 1);
  assert.equal(report.coverage.invalidTimestamps, 2);
  assert.equal(report.coverage.unsupportedEvents, 1);
  assert.equal(report.coverage.live, 1);
  assert.equal(report.coverage.historical, 2);
  assert.equal(report.coverage.tasks, 3);
  assert.equal(report.coverage.observationsComplete, null);
  assert.equal(report.projects[1].delivery.completed, 1);
  assert.deepEqual(report.portfolio.delivery.weeklyObservedCompletions, [{ start: '2026-12-14', count: 2 }]);
  assert.deepEqual(report.portfolio.delivery.monthlyObservedCompletions, [{ start: '2026-12-01', count: 2 }]);
});

test('rejects incoherent windows and retains task-specific prior observations for lead time', () => {
  const event = fixture();
  const rows = [
    event('task_created', 0),
    event('task_completed', 3),
    event('task_completed', 2, { projectId: 'portfolio-project-2' }),
  ];
  assert.throws(() => summarizeInsights(rows, { from: stamp(5), to: stamp(1) }), /Invalid Insights window/);
  assert.throws(() => summarizeInsights(rows, { from: 'yesterday' }), /Invalid Insights window/);
  const detail = inspectInsightsTask(rows, { projectId: 'portfolio-project-1', taskId: 'T-0001', from: stamp(1) });
  assert.equal(detail.coverage.events, 1);
  assert.equal(detail.metrics.delivery.leadTime.medianMs, 3 * 3600000);
  assert.equal(detail.timeline[0].eventType, 'task_completed');
});

test('retains ledger status observations without treating a provisional dispatch as execution', () => {
  const event = fixture();
  const rows = [
    event('task_status_changed', 0, { payload: { fromStatus: 'backlog', toStatus: 'open', rejected: '/private/path' } }),
    event('task_status_changed', 1, { payload: { fromStatus: 'ready', toStatus: 'in_progress' } }),
    event('run_started', 2, { runId: 'worker-run', payload: { kind: 'worker' } }),
    event('task_completed', 3),
  ];
  const report = summarizeInsights(rows);
  assert.equal(report.coverage.unsupportedEvents, 0);
  assert.equal(report.coverage.events, 4);
  assert.equal(report.portfolio.delivery.cycleTime.medianMs, 3600000);
  const task = inspectInsightsTask(rows, { projectId: 'portfolio-project-1', taskId: 'T-0001' });
  assert.equal(task.timeline[0].eventType, 'task_status_changed');
  assert.deepEqual(task.timeline[0].payload, { fromStatus: 'backlog', toStatus: 'open', status: null });
  assert.equal(exportInsightsJson(rows).observations[0].eventType, 'task_status_changed');
});

test('observed run union does not double count overlapping time or infer task completion', () => {
  const event = fixture();
  const rows = [
    event('run_started', 0, { runId: 'run-a' }), event('run_finished', 4, { runId: 'run-a' }),
    event('run_started', 2, { runId: 'run-b', projectId: 'portfolio-project-2' }),
    event('run_failed', 5, { runId: 'run-b', projectId: 'portfolio-project-2' }),
    event('run_timed_out', 5, { runId: 'unknown-start' }),
    event('run_finished', 5, { runId: null }),
    event('run_started', 1, { runId: 'ambiguous' }),
    event('run_started', 2, { runId: 'ambiguous' }),
    event('run_cancelled', 4, { runId: 'ambiguous' }),
  ];
  const report = summarizeInsights(rows, { from: stamp(1), to: stamp(7) });
  assert.equal(report.portfolio.delivery.completed, 0);
  assert.deepEqual(report.portfolio.execution, {
    started: 1, finished: 1, failed: 1, cancelled: 0, timedOut: 1,
    timeoutRate: { value: 1 / 3, numerator: 1, denominator: 3 },
    effortMs: 6 * 3600000, activeWallMs: 4 * 3600000, pairedRuns: 2,
    unmatchedTerminals: 1, ambiguousRuns: 1, missingRunId: 1,
    reviewerEffortMs: null, workerEffortMs: null, reviewToWorkerEffortRatio: null,
    effortWithoutObservedCompletionMs: 6 * 3600000, pairedRunsWithoutObservedCompletion: 2,
  });
  assert.equal(summarizeInsights([]).portfolio.execution.activeWallMs, null);
});

test('uses equivalent live and imported phase facts once and excludes genuinely conflicting evidence', () => {
  const event = fixture();
  const run = { runId: 'paired-run' };
  const start = { ...run, payload: { kind: 'worker' } };
  const finish = { ...run, payload: { kind: 'worker', exitCode: 0, signalled: false } };
  const rows = [
    event('run_started', 0, start),
    event('run_started', 0, { ...start, source: 'historical', observedAt: stamp(2) }),
    event('run_finished', 1, finish),
    event('run_finished', 1, { ...finish, source: 'historical', observedAt: stamp(2) }),
  ];
  const options = { signals: { 'multiple-runs-without-recorded-integration': 2 } };
  const report = summarizeInsights(rows, options);
  assert.equal(report.coverage.live, 2);
  assert.equal(report.coverage.historical, 2);
  assert.equal(report.portfolio.execution.pairedRuns, 1);
  assert.equal(report.portfolio.execution.started, 1);
  assert.equal(report.portfolio.execution.finished, 1);
  assert.equal(report.portfolio.execution.effortMs, 3600000);
  assert.equal(report.portfolio.execution.ambiguousRuns, 0);
  assert.deepEqual(report.signals, []);
  const exported = exportInsightsJson(rows);
  assert.equal(exported.observations.length, 4);
  assert.equal(new Set(exported.observations.map(row => row.run)).size, 1);
  const conflicting = summarizeInsights([...rows, event('run_failed', 1, {
    ...finish, payload: { kind: 'worker', exitCode: 2, signalled: false },
  })]);
  assert.equal(conflicting.portfolio.execution.pairedRuns, 0);
  assert.equal(conflicting.portfolio.execution.effortMs, null);
  assert.equal(conflicting.portfolio.execution.ambiguousRuns, 1);
});

test('quality includes only recorded verdicts and unambiguous review waiting periods', () => {
  const event = fixture();
  const first = [
    event('review_requested', 0), event('review_changes_required', 1),
    event('review_requested', 2), event('review_requested', 3), event('review_passed', 4),
    event('review_requested', 0, { taskId: 'T-0002' }),
    event('review_passed', 3, { taskId: 'T-0002' }),
    event('validation_completed', 3, { payload: { outcome: 'failed' } }),
    event('validation_completed', 4, { payload: { outcome: 'passed' } }),
    event('validation_completed', 4, { payload: { log: '/private/test.log' } }),
  ];
  const { quality } = summarizeInsights(first).portfolio;
  assert.deepEqual(quality.firstObservedReviewAcceptance, { value: 0.5, numerator: 1, denominator: 2 });
  assert.deepEqual(quality.changesRequiredRate, { value: 1 / 3, numerator: 1, denominator: 3 });
  assert.deepEqual(quality.reviewWait, {
    sampleCount: 2, eligible: 3, medianMs: 2 * 3600000, p90Ms: 3 * 3600000, p95Ms: 3 * 3600000,
  });
  assert.deepEqual(quality.validationFailureRate, { value: 0.5, numerator: 1, denominator: 2 });
  assert.equal(summarizeInsights(first.slice(0, 2)).portfolio.quality.firstObservedReviewAcceptance.value, null);
});

test('human observations never establish autonomy and signals retain bounded supporting references', () => {
  const event = fixture();
  const events = [
    event('task_completed', 5),
    event('human_input_requested', 1),
    event('human_input_received', 2),
    event('review_changes_required', 3),
    event('review_changes_required', 4),
    event('run_timed_out', 2, { runId: 'run-a' }),
    event('run_timed_out', 3, { runId: 'run-b' }),
  ];
  const report = summarizeInsights(events, { signals: { 'repeated-review-changes': 2 } });
  assert.equal(report.portfolio.human.recordedInterventions, 1);
  assert.equal(report.portfolio.human.completedWithoutIntervention, null);
  assert.equal(report.portfolio.human.interventionCoverage, null);
  assert.equal(report.portfolio.human.recordedInterventionsPerCompletedTask.value, 1);
  assert.deepEqual(report.signals.map(signal => signal.rule), ['repeated-review-changes', 'repeated-run-timeouts']);
  assert.deepEqual(report.signals[1].runIds, ['run-a', 'run-b']);
  assert.equal(report.signals[0].eventIds.length, 2);
  assert.equal(report.signals[0].investigate, 'inspect-review-findings');
  assert.equal(summarizeInsights([event('task_completed', 1)]).portfolio.human.completedWithoutIntervention, null);
});

test('keeps usage totals, missing values, conflicts and separate money kinds exact', () => {
  const event = fixture();
  const canonical = {
    sourceRecordId: '1'.repeat(64), model: 'local-model', provider: 'local',
    payload: { inputTokens: 20, cachedInputTokens: 10, outputTokens: 11, reasoningTokens: 8, totalTokens: 31 },
  };
  const conflict = { sourceRecordId: '2'.repeat(64) };
  const metrics = summarizeInsights([
    event('usage_reported', 1, canonical), event('token_usage_reported', 1, canonical),
    event('usage_reported', 1, { ...conflict, payload: { totalTokens: 10 } }),
    event('token_usage_reported', 1, { ...conflict, payload: { totalTokens: 11 } }),
    event('cost_reported', 1, { payload: { kind: 'actual', currency: 'EUR', amountMicros: 0 } }),
    event('cost_reported', 1, { payload: { kind: 'api-equivalent', currency: 'USD', amountMicros: 1000 } }),
    event('cost_reported', 1, { payload: { kind: 'subscription-allocation', currency: 'USD', amountMicros: 80000 } }),
    event('cost_reported', 1, { payload: {
      kind: 'api-equivalent', currency: 'USD', amountMicros: 20000,
      pricingSource: 'owner-config', pricingEffectiveAt: stamp(0),
    } }),
  ]).portfolio.usage;
  assert.deepEqual(metrics.totals.totalTokens, { value: 31, samples: 1 });
  assert.deepEqual(metrics.totals.cachedInputTokens, { value: 10, samples: 1 });
  assert.equal(metrics.conflictingTokenReports, 2);
  assert.deepEqual(metrics.costs, [
    { kind: 'actual', currency: 'EUR', amountMicros: 0, samples: 1 },
    { kind: 'subscription-allocation', currency: 'USD', amountMicros: 80000, samples: 1 },
    { kind: 'api-equivalent', currency: 'USD', amountMicros: 20000, samples: 1 },
  ]);
  assert.deepEqual(summarizeInsights([]).portfolio.usage.totals.totalTokens, { value: null, samples: 0 });
});

test('redacts every nested export field, scopes projects and makes spreadsheet text inert', () => {
  const event = fixture();
  const sensitive = {
    projectId: 'private.project', taskId: 'private.task', eventId: 'private.event', runId: 'private.run',
    model: 'private.model', sourceRecordId: 'f'.repeat(64), actorId: 'private.actor',
    payload: { inputTokens: 5, prompt: 'private.prompt', details: ['private.content'] },
  };
  const rows = [event('usage_reported', 1, sensitive), event('task_created', 2)];
  const exported = exportInsightsJson(rows, { projectId: 'private.project' });
  assert.equal(exported.projects.length, 1);
  assert.equal(exported.observations.length, 1);
  assert.equal(exported.observations[0].project, exported.projects[0].project);
  assert.equal(exported.observations[0].payload.inputTokens, 5);
  const json = JSON.stringify(exported);
  assert.doesNotMatch(json, /private\.|f{64}/);
  const csv = exportInsightsCsv(rows, { projectId: 'private.project' });
  assert.doesNotMatch(csv, /private\.|f{64}/);
  assert.equal(csv.split('\r\n').length, 4);
  assert.match(csv, /"project-1"/);
  for (const text of ['=1+1', '  +1', '\u00a0-1', '\n@x', '\talpha', '＝x', '\r=HYPERLINK("test")']) {
    assert.equal(csvCell(text), '"\'' + text.replaceAll('"', '""') + '"');
  }
  assert.equal(csvCell(-2), '"-2"');
  assert.equal(csvCell('plain, "quoted"'), '"plain, ""quoted"""');
});
