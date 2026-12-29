'use strict';

require('./helpers/env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { Readable } = require('node:stream');
const { tempDir } = require('./helpers/tmp');
const { removeTree } = require('./helpers/rm');
const { SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait');
const {
  readInsights, ingestInsights, enrollInsights, bindInsightsAlias, verifyInsightsAlias, disableInsights,
} = require('../server/insights');
const { observeCodexHook } = require('../server/insights-observer');
const { summarizeInsights, exportInsightsJson, exportInsightsCsv } = require('../server/insights-metrics');

const execute = promisify(execFile);
const cliPath = path.resolve(__dirname, '../bin/briefboard-init.mjs');
const windowsHookPath = path.join(path.dirname(cliPath), 'insights-codex-hook.cmd');
const defaultWindowsNode = 'C:\\Program Files\\nodejs\\node.exe';
const verifyWindowsShells = process.platform === 'win32' && !/\s/.test(windowsHookPath) &&
  process.execPath.toLowerCase() === defaultWindowsNode.toLowerCase();

function cli(project, home, args) {
  return execute(process.execPath, [cliPath, 'insights', ...args], {
    cwd: project, env: { ...process.env, BRIEFBOARD_HOME: home }, timeout: SPAWN_WAIT_BUDGET_MS,
  });
}

function hook(cwd, home, packet, { managed, alias = 'LUNA', shell } = {}) {
  return new Promise((resolve, reject) => {
    let program = process.execPath;
    let args = [cliPath, 'insights', 'codex-hook', '--alias', alias];
    const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    if (shell === 'cmd') {
      program = path.join(system32, 'cmd.exe');
      args = ['/d', '/s', '/c', windowsHookPath];
    } else if (shell === 'powershell') {
      program = path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsHookPath];
    }
    const child = spawn(program, args, {
      cwd, env: { ...process.env, BRIEFBOARD_HOME: home, ...(managed ? { AGENTBOARD_ROOT: cwd } : {}) },
      timeout: SPAWN_WAIT_BUDGET_MS, windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') reject(error); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof packet === 'string' ? packet : JSON.stringify(packet));
  });
}

test('documented Codex hooks record distinct boundaries silently and never associate a task', async (t) => {
  const root = tempDir('briefboard-direct-observer-');
  t.after(() => removeTree(root));
  const home = path.join(root, 'owner');
  const project = path.join(root, 'private-project');
  const other = path.join(root, 'other-project');
  await fs.mkdir(project);
  await fs.mkdir(other);
  const transcript = path.join(root, 'private-transcript.jsonl');
  // The adapter must not need the transcript even if the advertised path
  // identifies a directory rather than a file.
  await fs.mkdir(transcript);
  const start = {
    cwd: project, session_id: 'PRIVATE_SESSION_ID', hook_event_name: 'SessionStart', source: 'startup',
    model: 'gpt-5.3-codex', transcript_path: transcript, prompt: 'PRIVATE_PROMPT',
  };
  const end = { ...start, hook_event_name: 'SessionEnd', reason: 'other', model: 'PRIVATE_MODEL' };
  const run = async (packet, options) => {
    const result = await hook(project, home, packet, options);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, '');
    return result;
  };
  const direct = (packet) => observeCodexHook(project, {
    home, alias: 'LUNA', input: Readable.from([typeof packet === 'string' ? packet : JSON.stringify(packet)]),
  });
  await run(start);
  assert.deepEqual((await readInsights({ home })).events, []);
  const enrollment = await enrollInsights(project, { home });
  await cli(project, home, ['alias', '--name', 'L\u016aNA']);
  await bindInsightsAlias(project, 'luna', { home });
  await enrollInsights(other, { home });
  await assert.rejects(bindInsightsAlias(other, 'LUNA', { home }), /project-alias-conflict/);
  await assert.rejects(verifyInsightsAlias(enrollment, 'unknown', { home }), /project-alias-mismatch/);
  await run(start, { managed: true });
  await direct({ ...start, cwd: other });
  await direct({ ...start, source: 'resume' });
  await direct({ ...start, source: 'compact' });
  await direct({ ...start, hook_event_name: 'Stop' });
  await direct({ ...end, reason: 'unsupported' });
  await direct('not JSON');
  await direct({ ...start, unused: 'x'.repeat(70 * 1024) });
  assert.deepEqual((await readInsights({ home })).events, []);

  const startOptions = verifyWindowsShells ? { shell: 'cmd' } : undefined;
  await Promise.all([run(start, startOptions), run(start, startOptions)]);
  await run(end, verifyWindowsShells ? { shell: 'powershell' } : undefined);
  const first = (await readInsights({ home })).events;
  await direct(start);
  await direct(end);
  assert.deepEqual((await readInsights({ home })).events, first);
  await direct({ ...end, session_id: 'PRIVATE_END_ONLY' });
  const invalid = await ingestInsights(enrollment.projectId, [{
    eventType: 'observer_session_started', source: 'observer', sourceRecordId: 'unsafe-association',
    occurredAt: new Date().toISOString(), taskId: 'T-0001', payload: { adapter: 'codex-hook' },
  }], { home });
  assert.deepEqual(invalid, { inserted: 0, duplicates: 0, dropped: 1 });

  const fresh = JSON.parse((await cli(project, home, ['status'])).stdout);
  const { events } = await readInsights({ home });
  assert.equal(fresh.health.records, 3);
  assert.equal(events.length, 3);
  assert.ok(events.every((event) => event.source === 'observer' && event.taskId === null && event.runId === null &&
    event.projectId === enrollment.projectId));
  const report = summarizeInsights(events).portfolio;
  assert.equal(report.coverage.direct, 3);
  assert.equal(report.coverage.live, 0);
  assert.equal(report.coverage.historical, 0);
  assert.equal(report.execution.pairedRuns, 0);
  assert.equal(report.directExecution.started, 1);
  assert.equal(report.directExecution.ended, 2);
  assert.equal(report.directExecution.knownModelObservations, 1);
  assert.equal(report.directExecution.observedSessionWindow.sampleCount, 1);
  assert.equal(report.directExecution.observedSessionWindow.eligible, 2);
  assert.equal(report.usage.totals.totalTokens.value, null);
  assert.deepEqual(report.usage.costs, []);

  const managed = { schemaVersion: 1, projectId: enrollment.projectId, taskId: 'T-0001', runId: 'managed-run', source: 'live' };
  const startAt = first[0].occurredAt;
  const endAt = new Date(Date.parse(startAt) + 1000).toISOString();
  const starts = { ...managed, eventId: 'start-live', eventType: 'run_started',
    occurredAt: startAt, observedAt: startAt, payload: { kind: 'worker' } };
  const ends = { ...managed, eventId: 'end-live', eventType: 'run_finished',
    occurredAt: endAt, observedAt: endAt, payload: { kind: 'worker', exitCode: 0, signalled: false } };
  const overlap = summarizeInsights([...events, starts, ends,
    { ...starts, source: 'historical', eventId: 'start-history' },
    { ...ends, source: 'historical', eventId: 'end-history' }]).portfolio;
  assert.equal(overlap.execution.pairedRuns, 1);
  assert.equal(overlap.directExecution.started, 1);
  const csv = exportInsightsCsv(events);
  assert.match(csv, /direct_observations/);
  const publicJson = exportInsightsJson(events);
  assert.equal(new Set(publicJson.observations.map((row) => row.observedSession)).size, 2);
  const redacted = JSON.stringify(publicJson);
  for (const secret of ['PRIVATE_', 'luna', 'L\u016aNA', 'private-project', 'private-transcript', 'gpt-5.3-codex',
    enrollment.projectId, events[0].sourceRecordId]) {
    assert.ok(!redacted.includes(secret), 'observer export does not expose ' + secret);
    assert.ok(!csv.includes(secret), 'observer CSV does not expose ' + secret);
  }
  await disableInsights(project, { home });
  await direct({ ...start, session_id: 'PRIVATE_DISABLED' });
  assert.equal((await readInsights({ home })).events.length, 3);
  t.diagnostic('Direct hook evidence: 1 start, 2 ends, 1 matched wall-clock window; ' +
    (verifyWindowsShells ? 'exact Windows launcher exercised via CMD and PowerShell.' : 'portable CLI entrypoint exercised.'));
});
