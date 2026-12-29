'use strict';

require('./helpers/env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./helpers/tmp.js');
const { waitFor, SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');
const { createSessionRunner } = require('../server/sessions.js');
const { enrollInsights, ingestInsights, readInsights } = require('../server/insights.js');
const { summarizeInsights, exportInsightsJson } = require('../server/insights-metrics.js');
const { parseManagedAttribution, managedLaunchAttribution } = require('../server/insights-attribution.js');

const taskId = 'T-0001';
const day = '2026-08-01T12:00:00.000Z';

test('managed worker and reviewer preserve independent opt-in provider attribution across retries', async (t) => {
  const root = tempDir('briefboard-insights-managed-');
  const home = path.join(root, 'analytics');
  const project = path.join(root, 'project');
  const savedHome = process.env.BRIEFBOARD_HOME;
  process.env.BRIEFBOARD_HOME = home;
  t.after(() => { process.env.BRIEFBOARD_HOME = savedHome; });
  fs.mkdirSync(path.join(project, 'doc'), { recursive: true });
  fs.writeFileSync(path.join(project, 'doc', 'backlog.md'), '# Backlog\n\n## T-0001 · Major · PRIVATE_TASK\n- type: bug\n- status: in_progress\n\n');
  const script = path.join(root, 'agent-fixture.cjs');
  fs.writeFileSync(script, "console.log('PRIVATE_FIXTURE_OUTPUT'); console.log('total-used: 42'); " +
    "process.exitCode = process.argv[2] === 'failed-kimi-fixture' ? 7 : 0;\n");
  const command = '"' + process.execPath + '" "' + script + '" {profile}';
  const specs = [
    { profile: 'codex-fixture', role: 'worker', harness: 'codex', provider: 'openai', model: 'gpt-5.4', usage: 'declared-total-tokens' },
    { profile: 'review-fixture', role: 'reviewer', harness: 'claude-code', provider: 'anthropic', model: 'claude-sonnet-4-6', usage: 'declared-total-tokens' },
    { profile: 'failed-kimi-fixture', role: 'worker', harness: 'kimi-cli', provider: 'moonshot', model: 'kimi-k2.5' },
    { profile: 'kimi-via-claude-fixture', role: 'worker', harness: 'claude-code', provider: 'moonshot', model: 'kimi-k2.5' },
    { profile: 'custom-fixture', role: 'worker', harness: 'custom', provider: 'custom:private-backend', model: 'org/model-1', endpoint: 'PRIVATE_ENDPOINT' },
    { profile: 'unknown-fixture', role: 'worker', harness: 'PRIVATE_HARNESS', provider: 'vendor-without-declaration', model: 'sk-PRIVATE_SECRET' },
  ];
  const { projectId } = await enrollInsights(project, { home });
  const runner = createSessionRunner({ project, workerCommand: command, orchestratorCommand: command,
    profiles: specs.map(row => row.profile), insightsAttribution: JSON.stringify(specs), tokensPattern: 'total-used: (\\d+)', tokensMode: 'last' });
  try {
    for (const [index, spec] of specs.entries()) {
      const kind = spec.role === 'reviewer' ? 'orchestrator' : 'worker';
      const launch = await runner.startSession(taskId, { kind, profile: index === 0 ? undefined : spec.profile });
      assert.equal(launch.started, true, JSON.stringify(launch));
      await waitFor(async () => {
        const { events } = await readInsights({ home, projectId });
        const terminals = events.filter(row => ['run_finished', 'run_failed'].includes(row.eventType));
        return terminals.length === index + 1 && events.filter(row => row.eventType === 'token_usage_reported').length === Math.min(index + 1, 2);
      }, SPAWN_WAIT_BUDGET_MS, 'committed managed terminal and opted-in usage');
    }
  } finally {
    await runner.shutdown();
  }

  const { events } = await readInsights({ home, projectId });
  const attributes = events.filter(row => row.eventType === 'run_attributed');
  assert.equal(new Set(attributes.map(row => row.runId)).size, specs.length);
  assert.deepEqual(attributes.map(row => row.payload), specs.map((spec, index) => ({
    role: spec.role, taskType: 'bug', harness: index === 5 ? null : spec.harness,
    provider: index === 5 ? null : spec.provider, model: index === 5 ? null : spec.model,
    provenance: index === 5 ? 'unknown' : 'owner-declared',
  })));
  assert.deepEqual(events.filter(row => row.eventType === 'run_failed').map(row => row.runId), [attributes[2].runId]);
  assert.deepEqual(events.filter(row => row.eventType === 'token_usage_reported').map(row => [row.runId, row.payload]),
    attributes.slice(0, 2).map(row => [row.runId, { totalTokens: 42, provenance: 'configured-session-counter' }]));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|-fixture/);
  assert.equal(events.some(row => ['task_completed', 'integration_completed', 'review_passed'].includes(row.eventType)), false);

  const firstRun = attributes[0].runId;
  const repeatedHistorical = events.filter(row => row.runId === firstRun && ['run_started', 'run_finished'].includes(row.eventType))
    .map(row => ({ ...row, source: 'historical', sourceRecordId: row.eventType + ':historical' }));
  const separateFacts = [
    { eventType: 'review_criterion_recorded', payload: { reviewRecord: 1, criterion: 1, verdict: 'satisfied', evidenceReferences: 1 } },
    { eventType: 'approval_granted', payload: {} },
    { eventType: 'integration_reachability_observed', payload: { verification: 'task-branch-reachable' } },
  ].map(fact => ({ ...fact, taskId, source: 'live', occurredAt: day, sourceRecordId: fact.eventType }));
  const imported = await ingestInsights(projectId, [...repeatedHistorical, ...separateFacts], { home });
  assert.equal(imported.inserted, 5);
  const reopened = (await readInsights({ home, projectId })).events;
  const report = summarizeInsights(reopened);
  const totals = report.portfolio.managedAttempts;
  assert.equal(totals.attempts, 6);
  assert.equal(totals.started, 6);
  assert.equal(totals.finished, 5);
  assert.equal(totals.failed, 1);
  assert.equal(totals.durationSamples, 6);
  assert.equal(totals.reportedTotalTokens, 84);
  assert.equal(totals.tokenSamples, 2);
  assert.equal(totals.coverage.missingLaunchMetadata, 1);
  assert.equal(totals.byProvider.find(row => row.value === 'moonshot').attempts, 2);
  assert.equal(totals.byHarness.find(row => row.value === 'claude-code').attempts, 2);
  assert.equal(totals.byModel.find(row => row.value === 'kimi-k2.5').attempts, 2);
  assert.equal(totals.byRole.find(row => row.value === 'reviewer').attempts, 1);
  assert.equal(totals.byTaskType.find(row => row.value === 'bug').attempts, 6);
  assert.equal(report.projects[0].managedAttempts.attempts, totals.attempts);
  assert.equal(report.portfolio.quality.recordedReviewCriteria, 1);
  assert.equal(report.portfolio.human.recordedInterventions, 1);
  assert.deepEqual(report.portfolio.usage.costs, []);
  const exported = exportInsightsJson(reopened);
  assert.equal(exported.portfolio.managedAttempts.byProvider.find(row => row.value === 'moonshot').attempts, 2);
  assert.doesNotMatch(JSON.stringify(exported), /gpt-5\.4|claude-sonnet|kimi-k2\.5|org\/model|private-backend|PRIVATE_|-fixture/);
});

test('malformed, duplicate or role-mismatched opt-in declarations leave attribution unknown', () => {
  const row = { role: 'worker', profile: 'same', harness: 'codex', provider: 'openai', model: 'gpt-5.4' };
  const malformed = parseManagedAttribution('{not json');
  const duplicate = parseManagedAttribution(JSON.stringify([row, { ...row, provider: 'moonshot' }]));
  assert.deepEqual(managedLaunchAttribution(malformed, 'worker', 'same', 'feature').payload, {
    role: 'worker', taskType: 'feature', harness: null, provider: null, model: null, provenance: 'unknown',
  });
  assert.equal(managedLaunchAttribution(duplicate, 'worker', 'same', null).payload.provider, null);
  assert.equal(managedLaunchAttribution(parseManagedAttribution(JSON.stringify([row])), 'orchestrator', 'same', null).payload.harness, null);
});

test('both components of a qualified model identifier reject credential-shaped input', () => {
  const modelFor = (model) => {
    const raw = JSON.stringify([{ profile: '', role: 'worker', harness: 'custom', provider: 'custom', model }]);
    return managedLaunchAttribution(parseManagedAttribution(raw), 'worker', '', null).payload.model;
  };
  assert.equal(modelFor('synthetic-provider/sk-SYNTHETIC-NOT-A-SECRET'), null);
  assert.equal(modelFor('synthetic-provider:ghp_SYNTHETIC_NOT_A_SECRET'), null);
  assert.equal(modelFor('sk-SYNTHETIC-PREFIX/model-1'), null);
  assert.equal(modelFor('synthetic-provider/model-1.2'), 'synthetic-provider/model-1.2');
});
