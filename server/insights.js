'use strict';

const fs = require('node:fs');
const io = fs.promises;
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { cleanManagedAttribution, validReportedTokens } = require('./insights-attribution');

const { USAGE, cleanObserver, observedModel } = require('./insights-usage');

const VERSION = 1;
// Older collectors accept any version-one enrollment as an unconditional grant.
const SOURCE_ENROLLMENT_VERSION = 2;
const SHARDS = 256;
const RECORD_BYTES = 2048;
const CHARGED_BYTES = 4096;
const MAX_BATCH = 128;
const MAX_QUEUE = 128;
const MAX_READ = 50000;
const DEFAULT_POLICY = { retentionDays: 365, maxBytes: 500 * 1024 ** 2 };
const TASK_ID = /^T-[0-9]{4,}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const STAGE = /^\.[0-9a-f-]{36}\.stage$/;
const SHARD = /^[0-9a-f]{2}$/;
const STATUSES = new Set(['backlog', 'open', 'ready', 'in_progress', 'review', 'done', 'cancelled']);
const KINDS = new Set(['briefing', 'worker', 'reviewer', 'orchestrator']);
const TRANSITIONS = new Set([
  'task_status_changed', 'task_ready', 'task_started', 'task_resumed',
  'task_completed', 'task_cancelled', 'task_reopened', 'review_requested',
  'review_changes_required',
]);
const RUNS = new Set(['run_started', 'run_finished', 'run_failed', 'run_cancelled']);
const OBSERVER_EVENTS = new Set([
  'observer_session_started', 'observer_session_ended', USAGE,
]);
const CRITERION_VERDICTS = new Set(['satisfied', 'not-satisfied', 'insufficient-evidence']);
const health = { dropped: 0, lastError: null, lastIngestedAt: null };
let pending = 0;
let queue = Promise.resolve();

function now() {
  return new Date().toISOString();
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function dataRoot(home) {
  return path.resolve(home ?? require('./trace').briefboardHome(), 'insights-v1');
}

function foldedPath(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function iso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  const time = new Date(value);
  return Number.isFinite(time.valueOf()) && time.toISOString() === value;
}

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function fail(reason) {
  const error = new Error('Insights: ' + reason);
  error.insightsReason = reason;
  throw error;
}

function noteDrop(reason, count = 1) {
  health.dropped = Math.min(Number.MAX_SAFE_INTEGER, health.dropped + count);
  if (health.lastError === null) process.emitWarning('Insights collection incomplete (' + reason + ')', { code: 'BRIEFBOARD_INSIGHTS' });
  health.lastError = reason;
}

async function directory(dir, create = false) {
  let meta;
  try {
    meta = await io.lstat(dir);
  } catch (error) {
    if (!create || error.code !== 'ENOENT') throw error;
    const parent = path.dirname(dir);
    if (parent === dir) throw error;
    await directory(parent, true);
    await io.mkdir(dir, { mode: 0o700 }).catch((mkdirError) => {
      if (mkdirError.code !== 'EEXIST') throw mkdirError;
    });
    meta = await io.lstat(dir);
  }
  if (!meta.isDirectory() || meta.isSymbolicLink() ||
      foldedPath(await io.realpath(dir)) !== foldedPath(dir)) fail('unsafe-data-directory');
}

async function readJson(file, limit = RECORD_BYTES) {
  const before = await io.lstat(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(limit)) fail('invalid-record');
  const fd = await io.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const meta = await fd.stat({ bigint: true });
    if (!meta.isFile() || meta.ino !== before.ino || meta.dev !== before.dev || meta.size > BigInt(limit)) fail('invalid-record');
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    if (BigInt(bytesRead) !== meta.size) fail('invalid-record');
    return { value: JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')), bytes: bytesRead };
  } finally {
    await fd.close();
  }
}

async function optionalJson(file, limit) {
  try {
    return (await readJson(file, limit)).value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// A same-directory hard link publishes a finished immutable file without
// replacing a competing writer's record. NTFS and ordinary POSIX filesystems
// support this. Unsupported filesystems fail closed without an append fallback.
async function publish(file, contents) {
  const stage = path.join(path.dirname(file), '.' + randomUUID() + '.stage');
  const fd = await io.open(stage, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(contents, 'utf8');
      await fd.sync();
    } finally {
      await fd.close();
    }
    try {
      await io.link(stage, file);
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    await io.unlink(stage).catch(() => {});
  }
}

async function enrollmentLocator(projectRoot, root) {
  const canonical = await io.realpath(projectRoot);
  return path.join(root, 'enrollments', digest(foldedPath(canonical)) + '.json');
}

function enrollmentSources(saved) {
  // The original enrollment explicitly authorized managed events only.
  if (saved.schemaVersion === VERSION && Object.keys(saved).length === 2 && Object.hasOwn(saved, 'projectId')) {
    return { managed: true, codex: false, claude: false, kimi: false };
  }
  const { sources, revision } = saved;
  if (saved.schemaVersion !== SOURCE_ENROLLMENT_VERSION ||
      Object.keys(saved).length !== 4 || typeof revision !== 'string' || !UUID.test(revision) || !object(sources) ||
      Object.keys(sources).length !== 4 ||
      !['managed', 'codex', 'claude', 'kimi'].every(key => typeof sources[key] === 'boolean')) {
    fail('invalid-consent');
  }
  return sources;
}

async function getEnrollment(projectRoot, { home, includeDisabled = false, details = false } = {}) {
  const root = dataRoot(home);
  try {
    await directory(path.join(root, 'enrollments'));
    const locator = await enrollmentLocator(projectRoot, root);
    const saved = (await readJson(locator)).value;
    if (!object(saved)) fail('invalid-enrollment');
    if (typeof saved.projectId !== 'string' || !UUID.test(saved.projectId)) fail('invalid-enrollment');
    await directory(path.join(root, 'disabled'));
    const disabled = await io.lstat(path.join(root, 'disabled', path.basename(locator))).then(
      () => true, error => { if (error.code !== 'ENOENT') throw error; return false; });
    if (disabled && !includeDisabled) return null;
    const sources = enrollmentSources(saved);
    if (details) return { projectId: saved.projectId, sources, revision: saved.revision ?? null, disabled };
    return { projectId: saved.projectId };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function projectExists(root, projectId) {
  if (typeof projectId !== 'string' || !UUID.test(projectId)) fail('invalid-project-id');
  await directory(path.join(root, 'projects'));
  const saved = await optionalJson(path.join(root, 'projects', projectId + '.json'));
  if (!saved || saved.schemaVersion !== VERSION || saved.projectId !== projectId) fail('unknown-project');
}

async function replaceJson(file, record) {
  const stage = path.join(path.dirname(file), '.' + randomUUID() + '.stage');
  const fd = await io.open(stage, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(JSON.stringify(record), 'utf8');
      await fd.sync();
    } finally {
      await fd.close();
    }
    await io.rename(stage, file);
  } finally {
    await io.unlink(stage).catch(() => {});
  }
}

async function withEnrollmentLock(projectRoot, home, action) {
  const root = dataRoot(home);
  await directory(path.join(root, 'enrollments'), true);
  const lock = await enrollmentLocator(projectRoot, root) + '.lock';
  const fd = await io.open(lock, 'wx', 0o600);
  try {
    return await action();
  } finally {
    await fd.close();
    await io.unlink(lock);
  }
}

async function enrollInsights(projectRoot, { home, projectId, sources, locked = false } = {}) {
  if (!locked) return withEnrollmentLock(projectRoot, home, () =>
    enrollInsights(projectRoot, { home, projectId, sources, locked: true }));
  const root = dataRoot(home);
  await directory(root, true);
  await directory(path.join(root, 'enrollments'), true);
  await directory(path.join(root, 'projects'), true);
  await directory(path.join(root, 'disabled'), true);
  const locator = await enrollmentLocator(projectRoot, root);
  const existing = await optionalJson(locator);
  const record = (id, flags) => {
    const result = { schemaVersion: SOURCE_ENROLLMENT_VERSION, projectId: id, revision: randomUUID(),
      sources: flags ?? { managed: true, codex: false, claude: false, kimi: false } };
    enrollmentSources(result);
    return result;
  };
  if (existing) {
    enrollmentSources(existing);
    await projectExists(root, existing.projectId);
    if (projectId && existing.projectId !== projectId) fail('project-already-enrolled');
    // Re-enrollment must never bring back previously disabled observers.
    if (sources || !(await getEnrollment(projectRoot, { home }))) {
      await replaceJson(locator, record(existing.projectId, sources));
    }
    await io.unlink(path.join(root, 'disabled', path.basename(locator))).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    return { projectId: existing.projectId };
  }
  if (projectId) {
    await projectExists(root, projectId);
  } else {
    projectId = randomUUID();
    const marker = path.join(root, 'projects', projectId + '.json');
    if (!(await publish(marker, JSON.stringify({ schemaVersion: VERSION, projectId })))) fail('project-id-collision');
  }
  const published = await publish(locator, JSON.stringify(record(projectId, sources)));
  if (!published) {
    const current = await getEnrollment(projectRoot, { home });
    if (current?.projectId !== projectId) fail('concurrent-enrollment');
  }
  return { projectId };
}

async function disableInsights(projectRoot, { home, locked = false } = {}) {
  const enrollment = await getEnrollment(projectRoot, { home });
  if (!enrollment) return false;
  if (!locked) return withEnrollmentLock(projectRoot, home, () => disableInsights(projectRoot, { home, locked: true }));
  const root = dataRoot(home);
  const locator = await enrollmentLocator(projectRoot, root);
  return publish(path.join(root, 'disabled', path.basename(locator)), JSON.stringify({ schemaVersion: VERSION }));
}

function aliasPath(root, input) {
  const alias = typeof input === 'string' && input.length <= 64
    ? input.trim().normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    : '';
  if (!/^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/.test(alias)) fail('invalid-project-alias');
  return path.join(root, 'aliases', digest(alias) + '.json');
}

async function bindInsightsAlias(projectRoot, alias, { home } = {}) {
  const root = dataRoot(home);
  const file = aliasPath(root, alias);
  const project = await getEnrollment(projectRoot, { home });
  if (!project) fail('project-not-enrolled');
  await directory(path.dirname(file), true);
  const contents = JSON.stringify({ schemaVersion: VERSION, projectId: project.projectId });
  if (!(await publish(file, contents))) {
    const current = await optionalJson(file);
    if (current?.schemaVersion !== VERSION || current.projectId !== project.projectId) fail('project-alias-conflict');
  }
  return project;
}

async function verifyInsightsAlias(project, alias, { home } = {}) {
  const file = aliasPath(dataRoot(home), alias);
  try {
    await directory(path.dirname(file));
    const current = await optionalJson(file);
    if (current?.schemaVersion === VERSION && current.projectId === project.projectId) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  fail('project-alias-mismatch');
}

async function listInsightsProjects({ home } = {}) {
  const dir = path.join(dataRoot(home), 'projects');
  try {
    await directory(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const projects = [];
  for await (const entry of await io.opendir(dir)) {
    const projectId = entry.name.slice(0, -5);
    if (!entry.isFile() || !entry.name.endsWith('.json') || !UUID.test(projectId)) continue;
    const marker = await optionalJson(path.join(dir, entry.name));
    if (marker?.schemaVersion === VERSION && marker.projectId === projectId) projects.push({ projectId });
  }
  return projects.sort((a, b) => a.projectId.localeCompare(b.projectId));
}

async function readPolicy(root) {
  await directory(root);
  const saved = await optionalJson(path.join(root, 'policy.json')) ?? DEFAULT_POLICY;
  const { retentionDays, maxBytes } = saved;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < CHARGED_BYTES * SHARDS || maxBytes > 1024 ** 3) fail('invalid-policy');
  return { retentionDays, maxBytes };
}

function cleanObserverPayload(eventType, payload, runId, taskId) {
  const clean = object(payload) && cleanObserver(eventType, payload);
  if (!clean || runId !== null || taskId !== null) fail('invalid-observer-event');
  return clean;
}

function cleanPayload(eventType, payload, runId, taskId) {
  if (!object(payload) || typeof taskId !== 'string' || !TASK_ID.test(taskId) || taskId.length > 16) fail('invalid-event');
  if (RUNS.has(eventType)) {
    const { kind, exitCode, signalled } = payload;
    if (typeof runId !== 'string' || !UUID.test(runId) || !KINDS.has(kind)) fail('invalid-run');
    if (eventType === 'run_started') return { kind };
    if ((exitCode !== null && !Number.isSafeInteger(exitCode)) || typeof signalled !== 'boolean') fail('invalid-run');
    return { kind, exitCode, signalled };
  }
  if (eventType === 'run_attributed' || eventType === 'token_usage_reported') {
    if (typeof runId !== 'string' || !UUID.test(runId)) fail('invalid-run');
    if (eventType === 'run_attributed') {
      const attribution = cleanManagedAttribution(payload);
      if (!attribution.role) fail('invalid-attribution');
      return attribution;
    }
    if (payload.provenance !== 'configured-session-counter' || !validReportedTokens(payload.totalTokens)) fail('invalid-run-usage');
    return { totalTokens: payload.totalTokens, provenance: 'configured-session-counter' };
  }
  if (runId !== null) fail('invalid-event');
  if (eventType === 'review_requested' && payload.dispatch === 'started') return { dispatch: 'started' };
  if (TRANSITIONS.has(eventType)) {
    const { fromStatus, toStatus } = payload;
    if (!STATUSES.has(fromStatus) || !STATUSES.has(toStatus) || fromStatus === toStatus) fail('invalid-transition');
    return { fromStatus, toStatus };
  }
  if (eventType === 'task_snapshot') {
    if (!STATUSES.has(payload.status)) fail('invalid-snapshot');
    return { status: payload.status };
  }
  if (eventType === 'review_criterion_recorded') {
    const { reviewRecord, criterion, verdict, evidenceReferences } = payload;
    if (!Number.isSafeInteger(reviewRecord) || reviewRecord < 1 ||
        !Number.isSafeInteger(criterion) || criterion < 1 ||
        !CRITERION_VERDICTS.has(verdict) ||
        !Number.isSafeInteger(evidenceReferences) || evidenceReferences < 0) fail('invalid-review-criterion');
    return { reviewRecord, criterion, verdict, evidenceReferences };
  }
  if (eventType === 'integration_reachability_observed') {
    if (payload.verification !== 'task-branch-reachable') fail('invalid-integration-observation');
    return { verification: payload.verification };
  }
  if (eventType === 'approval_granted' || eventType === 'approval_denied') return {};
  if (eventType === 'task_created' || eventType === 'task_briefed') return {};
  fail('unsupported-event');
}

function recordFor(projectId, raw, observedAt, persisted = false) {
  const { eventType, occurredAt, source, sourceRecordId, runId = null, taskId = null, payload = {} } = raw;
  const observer = source === 'observer';
  if (!iso(occurredAt) || !iso(observedAt) ||
      (source !== 'live' && source !== 'historical' && !observer) ||
      observer !== OBSERVER_EVENTS.has(eventType) ||
      typeof sourceRecordId !== 'string' || !sourceRecordId.length || sourceRecordId.length > 512 ||
      (source === 'live' && eventType === 'task_snapshot') ||
      (persisted && !HASH.test(sourceRecordId))) fail('invalid-event');
  const sourceHash = persisted ? sourceRecordId : digest(sourceRecordId);
  const eventId = digest([projectId, source, eventType, sourceHash].join('\0'));
  return {
    schemaVersion: VERSION, eventId, eventType, occurredAt, observedAt, projectId,
    taskId, runId, source, sourceRecordId: sourceHash,
    ...(observer ? { model: observedModel(payload?.adapter, raw.model) } : {}),
    payload: observer ? cleanObserverPayload(eventType, payload, runId, taskId) : cleanPayload(eventType, payload, runId, taskId),
  };
}

async function storedRecord(file) {
  const { value, bytes } = await readJson(file);
  if (!object(value) || value.schemaVersion !== VERSION || !UUID.test(value.projectId)) fail('invalid-record');
  const event = recordFor(value.projectId, value, value.observedAt, true);
  if (event.eventId !== value.eventId || path.basename(file) !== event.eventId + '.json' ||
      path.basename(path.dirname(file)) !== event.eventId.slice(0, 2)) fail('invalid-record');
  return { event, bytes };
}

function verifyRepeat(existing, record) {
  if (record.source === 'observer') return;
  const retainFirstObservation = record.source === 'historical' && record.eventType === 'task_snapshot';
  if (existing.taskId !== record.taskId || existing.runId !== record.runId ||
      (!retainFirstObservation && existing.occurredAt !== record.occurredAt) ||
      JSON.stringify(existing.payload) !== JSON.stringify(record.payload)) fail('source-record-conflict');
}

function eventName(name) {
  return name.endsWith('.json') && HASH.test(name.slice(0, -5));
}

function cutoffFor(policy) {
  return new Date(Date.now() - policy.retentionDays * 86400000).toISOString();
}

async function reapExpired(dir, cutoff) {
  let removed = 0;
  await directory(dir);
  for await (const entry of await io.opendir(dir)) {
    if (!entry.isFile()) continue;
    const file = path.join(dir, entry.name);
    try {
      if (eventName(entry.name) && (await storedRecord(file)).event.observedAt < cutoff) {
        await io.unlink(file);
        removed++;
      } else if (STAGE.test(entry.name) && (await io.lstat(file)).mtimeMs < Date.now() - 86400000) {
        await io.unlink(file);
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !error.insightsReason && !(error instanceof SyntaxError)) throw error;
    }
  }
  return removed;
}

async function shardCount(dir, ceiling) {
  let count = 0;
  for await (const entry of await io.opendir(dir)) {
    if ((eventName(entry.name) || STAGE.test(entry.name)) && ++count >= ceiling) break;
  }
  return count;
}

async function ingestInsights(projectId, observations, { home } = {}) {
  if (!Array.isArray(observations) || observations.length > MAX_BATCH) fail('oversize-batch');
  const root = dataRoot(home);
  await projectExists(root, projectId);
  const policy = await readPolicy(root);
  const events = path.join(root, 'events');
  await directory(events, true);
  const maxPerShard = Math.floor(policy.maxBytes / CHARGED_BYTES / SHARDS);
  const result = { inserted: 0, duplicates: 0, dropped: 0 };
  for (const observation of observations) {
    try {
      const record = recordFor(projectId, observation, now());
      const text = JSON.stringify(record);
      if (Buffer.byteLength(text) > RECORD_BYTES) fail('oversize-record');
      const dir = path.join(events, record.eventId.slice(0, 2));
      await directory(dir, true);
      const target = path.join(dir, record.eventId + '.json');
      try {
        verifyRepeat((await storedRecord(target)).event, record);
        result.duplicates++;
        continue;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (await shardCount(dir, maxPerShard) >= maxPerShard) {
        await reapExpired(dir, cutoffFor(policy));
        if (await shardCount(dir, maxPerShard) >= maxPerShard) fail('storage-budget');
      }
      if (await publish(target, text)) {
        result.inserted++;
        health.lastIngestedAt = record.observedAt;
      } else {
        verifyRepeat((await storedRecord(target)).event, record);
        result.duplicates++;
      }
    } catch (error) {
      result.dropped++;
      noteDrop(error.insightsReason ?? 'store-unavailable');
    }
  }
  return result;
}

async function eachShard(root, visit) {
  const events = path.join(root, 'events');
  try {
    await directory(events);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for await (const entry of await io.opendir(events)) {
    if (!entry.isDirectory() || !SHARD.test(entry.name)) continue;
    const dir = path.join(events, entry.name);
    await directory(dir);
    if (await visit(dir)) break;
  }
}

async function readInsights({ home, projectId, limit = MAX_READ } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_READ) fail('invalid-read-limit');
  if (projectId !== undefined && (typeof projectId !== 'string' || !UUID.test(projectId))) fail('invalid-project-id');
  const root = dataRoot(home);
  const events = [];
  const coverage = { ...health, malformed: 0, truncated: false, logicalBytes: 0, records: 0, uncommitted: 0 };
  try {
    coverage.policy = await readPolicy(root);
    await eachShard(root, async (dir) => {
      for await (const entry of await io.opendir(dir)) {
        if (STAGE.test(entry.name)) coverage.uncommitted++;
        if (!eventName(entry.name)) continue;
        try {
          const { event, bytes } = await storedRecord(path.join(dir, entry.name));
          coverage.logicalBytes += bytes;
          coverage.records++;
          if (event.observedAt > (coverage.lastIngestedAt ?? '')) coverage.lastIngestedAt = event.observedAt;
          if (projectId && event.projectId !== projectId) continue;
          if (events.length >= limit) {
            coverage.truncated = true;
            return true;
          }
          events.push(event);
        } catch (error) {
          if (error.code !== 'ENOENT') coverage.malformed++;
        }
      }
      return false;
    });
  } catch (error) {
    if (error.code !== 'ENOENT') coverage.lastError = error.insightsReason ?? 'store-unavailable';
  }
  events.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.eventId.localeCompare(b.eventId));
  return { events, health: coverage };
}

async function pruneInsights({ home } = {}) {
  const root = dataRoot(home);
  const cutoff = cutoffFor(await readPolicy(root));
  let removed = 0;
  await eachShard(root, async (dir) => {
    removed += await reapExpired(dir, cutoff);
  });
  return { removed, cutoff };
}

async function setRetention(retentionDays, { home } = {}) {
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) fail('invalid-policy');
  const root = dataRoot(home);
  await directory(root, true);
  const policy = { ...await readPolicy(root), retentionDays };
  await replaceJson(path.join(root, 'policy.json'), policy);
  return policy;
}

// Keep project identity, preferences and operational records. Records we
// cannot attribute safely are never removed by a project-scoped request.
async function deleteInsights(project, confirmation, { home } = {}) {
  const root = dataRoot(home);
  const saved = await getEnrollment(project, { home, includeDisabled: true, details: true });
  if (!saved || confirmation !== saved.projectId) fail('confirm-project-id');
  if (!saved.disabled) fail('disable-before-delete');
  const locators = path.join(root, 'enrollments');
  for await (const entry of await io.opendir(locators)) {
    if (!eventName(entry.name)) continue;
    const locator = (await readJson(path.join(locators, entry.name))).value;
    if (locator?.projectId !== confirmation) continue;
    const marker = await optionalJson(path.join(root, 'disabled', entry.name));
    if (marker?.schemaVersion !== VERSION) fail('disable-before-delete');
  }
  let removed = 0;
  let unreadable = 0;
  await eachShard(root, async dir => {
    for await (const entry of await io.opendir(dir)) {
      if (!entry.isFile() || !eventName(entry.name)) continue;
      const file = path.join(dir, entry.name);
      let record;
      try {
        record = await storedRecord(file);
      } catch {
        unreadable++;
        continue;
      }
      if (record.event.projectId !== confirmation) continue;
      await io.unlink(file);
      removed++;
    }
  });
  return { removed, unreadable };
}

function trackingBacklog(backlogPath, tasks) {
  if (path.basename(backlogPath) !== 'backlog.md') return null;
  const doc = path.dirname(backlogPath);
  const project = path.dirname(doc);
  if (path.basename(doc) !== 'doc' || !enrolledAtBoundary(project)) return null;
  return {
    project,
    before: new Map(tasks.map((task) => [task.id, { status: task.status, briefs: task.briefs.length }])),
  };
}

function eventForTransition(fromStatus, toStatus) {
  if (toStatus === 'done') return 'task_completed';
  if (toStatus === 'cancelled') return 'task_cancelled';
  if (fromStatus === 'done' || fromStatus === 'cancelled') return 'task_reopened';
  if (fromStatus === 'open' && toStatus === 'ready') return 'task_ready';
  // A dispatch can commit a provisional move and then write its inverse.
  // From either ledger edge alone we cannot know whether a run or a review
  // completed. Report the committed state and use the separate run boundary.
  return 'task_status_changed';
}

function observeBacklog(snapshot, tasks) {
  if (!snapshot) return;
  const records = [];
  const occurredAt = now();
  for (const task of tasks) {
    const previous = snapshot.before.get(task.id);
    if (!previous) {
      records.push({ eventType: 'task_created', taskId: task.id, occurredAt, sourceRecordId: 'created:' + task.id });
    } else if (previous.status !== task.status) {
      records.push({
        eventType: eventForTransition(previous.status, task.status),
        taskId: task.id, occurredAt, sourceRecordId: randomUUID(),
        payload: { fromStatus: previous.status, toStatus: task.status },
      });
    }
    if (previous && previous.briefs < task.briefs.length) {
      records.push({ eventType: 'task_briefed', taskId: task.id, occurredAt, sourceRecordId: randomUUID() });
    }
  }
  observeInsights(snapshot.project, records);
}

function enrolledAtBoundary(project) {
  const root = dataRoot();
  const enrollments = path.join(root, 'enrollments');
  if (!fs.existsSync(enrollments)) return false;
  try {
    const key = digest(foldedPath(fs.realpathSync(project))) + '.json';
    return fs.existsSync(path.join(enrollments, key)) && !fs.existsSync(path.join(root, 'disabled', key));
  } catch {
    return false;
  }
}

function observeInsights(project, records) {
  if (!records.length || !enrolledAtBoundary(project)) return;
  if (records.length > MAX_BATCH || pending >= MAX_QUEUE) {
    noteDrop('queue-limit', records.length);
    return;
  }
  pending++;
  queue = queue.then(() => getEnrollment(project, { details: true }))
    .then((enrollment) => {
      if (!enrollment?.sources.managed) return;
      return ingestInsights(enrollment.projectId, records.map((record) => ({ ...record, source: 'live' })));
    })
    .catch((error) => noteDrop(error.insightsReason ?? 'store-unavailable', records.length))
    .finally(() => pending--);
}

function insightsRunId(taskId, startedAt) {
  const hash = digest(taskId + '\0' + startedAt);
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
}

function observeTaskFact(project, eventType, taskId, payload = {}) {
  observeInsights(project, [{ eventType, taskId, payload, occurredAt: now(), sourceRecordId: randomUUID() }]);
}

module.exports = {
  dataRoot, enrollInsights, disableInsights, getEnrollment, listInsightsProjects, withEnrollmentLock,
  bindInsightsAlias, verifyInsightsAlias, setRetention, deleteInsights,
  ingestInsights, readInsights, pruneInsights, trackingBacklog, observeBacklog, observeInsights, insightsRunId, observeTaskFact,
};
