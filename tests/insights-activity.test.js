'use strict';

require('./helpers/env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { tempDir } = require('./helpers/tmp');
const { enrollInsights, ingestInsights, readInsights } = require('../server/insights');
const { summarizeInsights, exportInsightsJson, exportInsightsCsv } = require('../server/insights-metrics');

const at = seconds => new Date(Date.UTC(2026, 1, 2, 0, 0, seconds)).toISOString();
const hash = id => createHash('sha256').update(id).digest('hex');
const start = 'observer_session_started';
const end = 'observer_session_ended';
const usage = 'observer_usage_reported';

function observation(eventType, time, session, adapter, model, fields = {}) {
  const fact = eventType === usage ? { sessionHash: hash(session), counter: 'delta' } : {};
  return {
    source: 'observer', eventType, occurredAt: at(time), model,
    sourceRecordId: eventType === usage ? session + ':turn:' + time : session,
    payload: { adapter, ...fact, ...fields },
  };
}

async function setup() {
  const home = tempDir('activity-home-');
  const { projectId } = await enrollInsights(tempDir('activity-project-'), { home });
  return {
    projectId,
    write: rows => ingestInsights(projectId, rows, { home }),
    read: async () => (await readInsights({ home })).events,
  };
}

test('direct usage survives restart and allows only known fields, adapters and models', async () => {
  const db = await setup();
  const session = 'synthetic-only-session';
  const sent = [
    observation(start, 0, session, 'claude-hook', 'claude-sonnet-4-5', { prompt: 'discard-all-content' }),
    observation(end, 3, session, 'claude-hook', 'discard-all-content'),
    observation(usage, 2, session, 'claude-hook', 'kimi-k2.5', {
      inputTokens: 25, outputTokens: 12, cacheWriteTokens: 3, response: 'discard-all-content',
    }),
  ];
  assert.deepEqual(await db.write(sent), { inserted: 3, dropped: 0, duplicates: 0 });
  assert.equal((await db.write(sent)).duplicates, 3);
  assert.equal((await db.write([
    observation(start, 0, 'bad', 'other-hook', 'gpt-5'),
    ...[{}, { inputTokens: -1 }, { totalTokens: 1.5 }, { counter: 'unit', outputTokens: 1 },
      { totalTokens: 1, sessionHash: 'no' }].map(fields => observation(usage, 6, 'bad', 'kimi-hook', null, fields)),
  ])).dropped, 6);
  const rows = await db.read();
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(row => row.model), ['claude-sonnet-4-5', 'kimi-k2.5', null]);
  assert.equal(rows[1].payload.cacheWriteTokens, 3);
  assert.equal(rows[1].payload.sessionHash, rows[0].sourceRecordId);
  assert.doesNotMatch(JSON.stringify(rows), /synthetic-only-session|discard-all-content/);
});

test('direct and managed sessions keep provider declarations separate even when client and model match', async () => {
  const db = await setup();
  const session = 'claude:private-session';
  await db.write([
    observation(start, 0, session, 'claude-hook', 'kimi-k2.5'),
    observation(end, 5, session, 'claude-hook', null),
    observation(start, 2, 'kimi:parallel', 'kimi-hook', null),
  ]);
  const managed = {
    projectId: db.projectId, source: 'live', schemaVersion: 1, taskId: 'T-0001', runId: 'managed',
    occurredAt: at(0), observedAt: at(0), eventId: 'managed-start', eventType: 'run_started', payload: { kind: 'worker' },
  };
  const rows = [...await db.read(), managed, { ...managed, eventId: 'copy', source: 'historical' },
    { ...managed, eventId: 'labels', eventType: 'run_attributed',
      payload: { role: 'worker', provenance: 'owner-declared', harness: 'claude-code', provider: 'moonshot', model: 'kimi-k2.5' } },
    { ...managed, eventId: 'managed-finish', eventType: 'run_finished', occurredAt: at(5), observedAt: at(5) },
  ];
  const { activity, portfolio } = summarizeInsights(rows);
  assert.equal(activity.sessions, 3);
  assert.equal(activity.activeProjects, 1);
  assert.equal(activity.incompleteSessions, 1);
  assert.equal(activity.byClient.find(row => row.value === 'claude').sessions, 2);
  assert.equal(activity.byProvider.find(row => row.value === null).sessions, 2);
  assert.equal(activity.byProvider.find(row => row.value === 'moonshot').sessions, 1);
  assert.deepEqual(activity.byModel.map(row => row.provenance).sort(), ['observed', 'owner-declared', 'unknown']);
  assert.equal(activity.byMode.find(row => row.value === 'direct').medianDurationMs, 5000);
  assert.equal(activity.byMode.find(row => row.value === 'managed').medianDurationMs, 5000);
  assert.equal(activity.bySource.find(row => row.value === 'kimi').lastEventAt,
    rows.find(row => row.payload.adapter === 'kimi-hook').observedAt);
  assert.equal(activity.recent.length, 5);
  assert.equal(portfolio.delivery.completed, 0);
  assert.equal(portfolio.usage.totals.totalTokens.value, null);
  assert.deepEqual(portfolio.usage.costs, []);
  assert.doesNotMatch(JSON.stringify(exportInsightsJson(rows)), /kimi-k2\.5|private-session|T-0001/);
});

test('each attempt contributes at most once and nested token categories never create a total', async () => {
  const db = await setup();
  const session = 'codex-session';
  const fact = (time, fields) => observation(usage, time, session, 'codex-hook', 'gpt-5.3-codex', fields);
  const a = fact(1, { inputTokens: 25, cachedInputTokens: 23, outputTokens: 20, reasoningTokens: 10 });
  const b = fact(2, { inputTokens: 10, outputTokens: 9, totalTokens: 19 });
  const runs = await Promise.all([db.write([a]), db.write([a]), db.write([a])]);
  assert.equal(runs.reduce((sum, item) => sum + item.inserted, 0), 1);
  const first = summarizeInsights(await db.read()).portfolio.usage;
  assert.equal(first.totals.totalTokens.value, null);
  await db.write([b, observation(start, 0, session, 'codex-hook', null)]);
  const rows = await db.read();
  const report = summarizeInsights([...rows, ...rows]);
  const { totals } = report.portfolio.usage;
  assert.equal(totals.inputTokens.value, 35);
  assert.equal(totals.cachedInputTokens.value, 23);
  assert.equal(totals.outputTokens.value, 29);
  assert.equal(totals.reasoningTokens.value, 10);
  assert.equal(totals.cacheWriteTokens.value, null);
  assert.deepEqual(totals.totalTokens, { value: 19, samples: 1 });
  assert.equal(report.activity.sessions, 1);
  assert.equal(report.activity.byClient[0].reportedTotalTokens, 19);
  const redacted = exportInsightsJson(rows);
  assert.equal(new Set(redacted.observations.map(row => row.observedSession)).size, 1);
  assert.equal(redacted.observations[1].payload.cachedInputTokens, 23);
  const csv = exportInsightsCsv(rows);
  assert.match(csv, /"cached_input_tokens"/);
  assert.match(csv, /"35","23","","29","10"/);
  for (const data of [csv, JSON.stringify(redacted)]) {
    assert.ok(!data.includes(db.projectId));
    assert.doesNotMatch(data, /[a-f0-9]{64}|gpt-5|codex-session|sessionHash/);
  }
});

test('cumulative snapshots use a baseline and never count decreases, duplicate readings or cross-project counters twice', async () => {
  const store = await setup();
  const total = (time, totalTokens) => observation(usage, time, 'one', 'codex-hook', null, { counter: 'cumulative', totalTokens });
  await store.write([total(1, 20), total(2, 20), total(3, 35)]);
  const events = await store.read();
  assert.equal(summarizeInsights(events).portfolio.usage.totals.totalTokens.value, 35);
  assert.equal(summarizeInsights(events, { from: at(2) }).portfolio.usage.totals.totalTokens.value, 15);
  assert.equal(summarizeInsights(events, { from: at(0) }).portfolio.usage.totals.totalTokens.value, null);
  const other = await setup();
  await other.write([total(1, 80)]);
  const both = summarizeInsights([...events, ...await other.read()]);
  assert.equal(both.activity.activeProjects, 2);
  assert.equal(both.activity.byClient[0].reportedTotalTokens, 115);
  assert.equal(both.activity.byProject.length, 2);
  await store.write([total(4, 1)]);
  const invalid = summarizeInsights(await store.read()).portfolio.usage;
  assert.equal(invalid.totals.totalTokens.value, null);
  assert.equal(invalid.conflictingTokenReports, 4);
});

test('today is a local calendar window and unsupported filters stay unavailable', async () => {
  const { insightsResponse } = require('../server/insights-api');
  const projectRoot = tempDir('report-project-');
  const home = tempDir('report-home-');
  const before = process.env.BRIEFBOARD_HOME;
  process.env.BRIEFBOARD_HOME = home;
  try {
    const report = await insightsResponse(new URL('http://localhost/api/insights?days=today'), { projectRoot });
    assert.equal(report.status, 200);
    const date = new Date(Date.parse(report.body.report.window.to) - 1);
    assert.equal(report.body.report.window.from, new Date(date.setHours(0, 0, 0, 0)).toISOString());
    assert.equal(report.body.report.activity.sessions, 0);
    assert.equal((await insightsResponse(new URL('http://localhost/api/insights?days=never'), { projectRoot })).status, 400);
  } finally {
    if (before == null) delete process.env.BRIEFBOARD_HOME;
    else process.env.BRIEFBOARD_HOME = before;
  }
});

test('historical runs never imply a live connection, even when live copies arrive later', () => {
  const historical = {
    projectId: 'demo', source: 'historical', schemaVersion: 1, taskId: 'T-0001', runId: 'managed',
    occurredAt: at(0), observedAt: at(10), eventId: 'history', eventType: 'run_started', payload: { kind: 'worker' },
  };
  const imported = summarizeInsights([historical]).activity.bySource[0];
  assert.equal(imported.sessions, 1);
  assert.equal(imported.lastEventAt, null);
  const live = { ...historical, source: 'live', eventId: 'live', observedAt: at(3) };
  const merged = summarizeInsights([historical, live]).activity.bySource[0];
  assert.equal(merged.sessions, 1);
  assert.equal(merged.lastEventAt, at(3));
});

test('direct observation identity survives replay with a different transport ID', async () => {
  const db = await setup();
  await db.write([observation(usage, 0, 'unique', 'codex-hook', null, { totalTokens: 7 })]);
  const [delivery] = await db.read();
  const report = summarizeInsights([delivery, { ...delivery, eventId: 'replay' }]);
  assert.equal(report.coverage.duplicateEvents, 1);
  assert.equal(report.portfolio.usage.totals.totalTokens.value, 7);
});
