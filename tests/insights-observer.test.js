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

  await cli(project, home, ['consent', '--enable', 'codex']);
  await run(start, { managed: true });
  await direct({ ...start, cwd: other });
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
  await direct({ ...start, source: 'resume' });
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

const { setSource } = require('../server/insights-consent');
const { observeClaudeHook, observeKimiHook } = require('../server/insights-observer');

function deliver(adapter, cwd, home, packet) {
  return adapter(cwd, { home, input: Readable.from([JSON.stringify({ cwd, ...packet })]) });
}

test('direct observation respects project boundaries, opt-outs and provider identity without a running board', async (t) => {
  const root = tempDir('briefboard-hooks-');
  t.after(() => removeTree(root));
  const home = path.join(root, 'profile');
  const project = path.join(root, 'Harbor Δ');
  const sub = path.join(project, 'src', 'deep');
  const nested = path.join(project, 'nested');
  const linked = path.join(project, 'tree');
  const namesake = path.join(root, 'other', 'Harbor Δ');
  for (const dir of [sub, nested, linked, namesake]) await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(path.join(nested, '.git'));
  await fs.writeFile(path.join(linked, '.git'), 'gitdir: ../.git/worktrees/tree\n');
  const start = {
    session_id: 'PRIVATE_SHARED', hook_event_name: 'SessionStart', source: 'startup',
    model: 'kimi-k2.5', profile: 'PRIVATE_PROFILE', session_title: 'PRIVATE_TITLE',
    prompt: 'PRIVATE_TEXT', transcript_path: 'PRIVATE_PATH',
  };
  const end = { ...start, hook_event_name: 'SessionEnd', reason: 'exit' };
  const read = async () => (await readInsights({ home })).events;
  const send = (adapter, dir, packet = start) => deliver(adapter, dir, home, packet);
  await setSource(project, 'claude', true, { home });
  for (const dir of [nested, linked, namesake]) await send(observeClaudeHook, dir);
  await send(observeClaudeHook, project, { ...start, cwd: namesake });
  await send(observeKimiHook, project);
  await send(observeCodexHook, sub);
  assert.deepEqual(await read(), []);
  await Promise.all([send(observeClaudeHook, sub), send(observeClaudeHook, sub)]);
  await send(observeClaudeHook, sub, { ...start, source: 'resume' });
  await send(observeClaudeHook, sub, { ...end, reason: 'prompt_input_exit' });
  await setSource(project, 'kimi', true, { home });
  await send(observeKimiHook, sub);
  await send(observeKimiHook, sub, end);
  await setSource(project, 'claude', false, { home });
  await send(observeClaudeHook, project, { ...start, session_id: 'PRIVATE_REVOKED' });
  await send(observeKimiHook, sub, { ...start, session_id: 'PRIVATE_NEXT', model: 'PRIVATE_MODEL' });
  const events = await read();
  assert.equal(events.length, 5);
  assert.equal(events.filter(x => x.payload.adapter === 'claude-hook').length, 2);
  assert.equal(events.filter(x => x.payload.adapter === 'kimi-hook').length, 3);
  assert.equal(new Set(events.map(x => x.sourceRecordId)).size, 3);
  assert.equal(events.filter(x => x.model === 'kimi-k2.5').length, 2);
  assert.ok(events.every(x => x.runId === null && x.taskId === null));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|Harbor/);

  await setSource(sub, 'codex', true, { home });
  await send(observeKimiHook, sub, { ...start, session_id: 'OTHER' });
  await disableInsights(sub, { home });
  await send(observeKimiHook, sub, { ...start, session_id: 'OTHER' });
  assert.equal((await read()).length, 5);
});

test('Codex usage is per attempt, retry-safe and limited to counters', async (t) => {
  const root = tempDir('briefboard-attempt-');
  t.after(() => removeTree(root));
  const home = path.join(root, 'profile');
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const event = {
    hook_event_name: 'PostModelRequest', session_id: 'PRIVATE_SESSION', request_id: 'PRIVATE_REQUEST',
    attempt_number: 1, status: 'failed', error: 'PRIVATE_ERROR', turn_id: 'PRIVATE_TURN',
    model: 'gpt-5.3-codex', token_usage: {
      input_tokens: 120, output_tokens: 15, total_tokens: 135, reasoning_output_tokens: 6,
      cached_input_tokens: 85, cache_write_input_tokens: 5, nested: 'PRIVATE_NESTED',
    },
  };
  const send = (packet) => deliver(observeCodexHook, project, home, packet);
  await send(event);
  assert.deepEqual((await readInsights({ home })).events, []);
  await setSource(project, 'codex', true, { home });
  const start = { ...event, hook_event_name: 'SessionStart', source: 'resume' };
  await send(start);
  await send({ ...start, session_id: 'COMPACT', source: 'compact' });
  await send(event);
  await send(event);
  await send({ ...event, attempt_number: 2, status: 'completed', token_usage: { output_tokens: 7 } });
  await send({ ...event, attempt_number: 3, token_usage: { input_tokens: -1 } });
  await send({ ...event, attempt_number: 4, token_usage: null });
  await send({ ...event, request_id: null });
  await send({ ...event, request_id: 'other', padding: 'x'.repeat(70000) });
  await send({ ...start, hook_event_name: 'Interrupt' });
  await disableInsights(project, { home });
  await send({ ...event, request_id: 'revoked' });
  const { events } = await readInsights({ home });
  assert.equal(events.length, 3);
  const usage = events.filter(row => row.eventType === 'observer_usage_reported');
  const sessionHash = events.find(row => row.eventType === 'observer_session_started').sourceRecordId;
  assert.equal(usage.length, 2);
  assert.deepEqual(usage.find(row => row.payload.inputTokens).payload, {
    adapter: 'codex-hook', counter: 'delta', sessionHash,
    inputTokens: 120, outputTokens: 15, totalTokens: 135, cachedInputTokens: 85, cacheWriteTokens: 5, reasoningTokens: 6,
  });
  assert.deepEqual(usage.find(row => row.payload.outputTokens === 7).payload,
    { adapter: 'codex-hook', counter: 'delta', sessionHash, outputTokens: 7 });
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
});
