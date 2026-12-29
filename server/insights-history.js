'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { HEADER_RE, FIELD_RE, STATUSES, TASK_ID_RE } = require('./parser');

const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_IMPORT_EVENTS = 40_000;
const MAX_BATCH_SIZE = 128;
const HISTORY_FILE = ['.briefboard', 'sessions', 'registry.json'];
const TASK_FILES = [
  ['backlog', ['doc', 'backlog.md']],
  ['archive', ['doc', 'backlog-archive.md']],
];
const RUN_KINDS = new Set(['briefing', 'worker', 'orchestrator', 'reviewer']);
const TIME_ZONE = /^(?:Z|[+-](?:0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)$/;
const STAMP = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?$/;
const safeError = code => Object.assign(new Error(code), { code });

function historyStamp(value, offset) {
  const match = typeof value === 'string' ? STAMP.exec(value) : null;
  if (!match || !TIME_ZONE.test(match[4] || offset || '')) return null;
  const civil = match[1] + 'T' + match[2] + (match[3] || '');
  const civilMs = Date.parse(civil + 'Z');
  if (!Number.isFinite(civilMs) || new Date(civilMs).toISOString().slice(0, 19) !== civil.slice(0, 19)) return null;
  const instant = Date.parse(civil + (match[4] || offset));
  return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function inspectSource(root, parts) {
  let file = root;
  for (let i = 0; i < parts.length; i++) {
    file = path.join(file, parts[i]);
    const metadata = await fs.lstat(file, { bigint: true });
    const expectedType = i === parts.length - 1 ? metadata.isFile() : metadata.isDirectory();
    if (!expectedType || metadata.isSymbolicLink() || path.relative(file, await fs.realpath(file)) !== '') {
      throw safeError('unsafe-source');
    }
    if (i === parts.length - 1) return { file, metadata };
  }
}

async function readSource(root, parts) {
  let handle;
  try {
    const before = await inspectSource(root, parts);
    if (before.metadata.size > BigInt(MAX_SOURCE_BYTES)) throw safeError('source-too-large');
    const flags = process.platform === 'win32' ? constants.O_RDONLY
      : constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    handle = await fs.open(before.file, flags);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(before.metadata, opened)) throw safeError('source-changed');
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const after = await inspectSource(root, parts);
    if (read !== bytes.length - 1 || !sameFile(opened, after.metadata) ||
        !sameFile(opened, await handle.stat({ bigint: true }))) throw safeError('source-changed');
    return { state: 'available', text: bytes.toString('utf8', 0, read) };
  } catch (error) {
    const states = ['unsafe-source', 'source-too-large', 'source-changed'];
    const state = states.includes(error.code) ? error.code : error.code === 'ENOENT' ? 'missing' : 'unavailable';
    return { state, text: '' };
  } finally {
    await handle?.close();
  }
}

// Reuse the official field and header syntax, including the first metadata block.
// Descriptions, titles and extra fields are never passed to the event store.
function ledgerTasks(text) {
  const rows = [];
  let row;
  for (const line of text.split(/\r?\n/)) {
    const header = HEADER_RE.exec(line);
    if (header) {
      row = { taskId: header[1] };
      rows.push(row);
      continue;
    }
    if (!row || !line.trim()) continue;
    const field = FIELD_RE.exec(line);
    if (!field) {
      row = null;
      continue;
    }
    if (field[1] === 'status' || field[1] === 'created') row[field[1]] = field[2].trim();
  }
  return rows;
}

function registryRuns(text) {
  try {
    const data = JSON.parse(text);
    if (data?.version !== 1 || !Array.isArray(data.sessions)) return null;
    const dropped = Object.values(data.dropped && typeof data.dropped === 'object' ? data.dropped : {})
      .filter(value => Number.isSafeInteger(value) && value > 0)
      .reduce((total, value) => Math.min(total + value, Number.MAX_SAFE_INTEGER), 0);
    const history = Array.isArray(data.history) ? data.history : [];
    return { rows: [...history, ...data.sessions], dropped };
  } catch {
    return null;
  }
}

async function importInsightsHistory(projectRoot, { home, dryRun = true, utcOffset } = {}) {
  if (utcOffset !== undefined && !TIME_ZONE.test(utcOffset)) throw safeError('invalid-utc-offset');
  const { getEnrollment, ingestInsights, insightsRunId } = require('./insights');
  const root = await fs.realpath(path.resolve(projectRoot));
  const enrollment = await getEnrollment(root, { home });
  if (!enrollment) throw safeError('project-not-enrolled');

  const { projectId } = enrollment;
  const now = new Date().toISOString();
  const coverage = {
    projectId, dryRun, sources: {}, tasks: 0, taskSnapshots: 0, taskCreationDates: 0, runs: 0, reviewerRuns: 0,
    completedRunDurations: 0, invalidRecords: 0, evictedRuns: 0, skippedClaimRecords: 0,
    unverifiedRunRecords: 0, candidates: 0, truncated: false,
    legacyTokenCountsUnavailable: true, reviewVerdictsUnavailable: true, reportedCostsUnavailable: true,
    earliest: null, latest: null,
  };
  const observed = [];
  function add(eventType, taskId, occurredAt, sourceRecordId, payload = {}, runId) {
    if (observed.length === MAX_IMPORT_EVENTS) {
      coverage.truncated = true;
      return false;
    }
    coverage.earliest = coverage.earliest === null || occurredAt < coverage.earliest ? occurredAt : coverage.earliest;
    coverage.latest = coverage.latest === null || occurredAt > coverage.latest ? occurredAt : coverage.latest;
    observed.push({ eventType, taskId, occurredAt, source: 'historical', sourceRecordId, payload, ...(runId ? { runId } : {}) });
    return true;
  }
  const tasks = new Set();
  for (const [name, parts] of TASK_FILES) {
    const source = await readSource(root, parts);
    coverage.sources[name] = source.state;
    for (const item of ledgerTasks(source.text)) {
      if (tasks.has(item.taskId)) {
        coverage.invalidRecords++;
        continue;
      }
      tasks.add(item.taskId);
      if (!STATUSES.includes(item.status)) {
        coverage.invalidRecords++;
        continue;
      }
      if (add('task_snapshot', item.taskId, now, 'ledger:' + item.taskId + ':status:' + item.status, { status: item.status })) {
        coverage.taskSnapshots++;
      }
      const created = historyStamp(item.created, utcOffset);
      if (created && add('task_created', item.taskId, created, 'ledger:' + item.taskId + ':created')) {
        coverage.taskCreationDates++;
      }
    }
  }
  coverage.tasks = tasks.size;
  const sessionSource = await readSource(root, HISTORY_FILE);
  coverage.sources.runs = sessionSource.state;
  const sessionData = registryRuns(sessionSource.text);
  if (sessionSource.state === 'available' && !sessionData) coverage.sources.runs = 'unsupported';
  const runs = new Set();
  if (sessionData) {
    coverage.evictedRuns = sessionData.dropped;
    for (const item of sessionData.rows) {
      if (item?.claimed === true) {
        coverage.skippedClaimRecords++;
        continue;
      }
      const startedAt = historyStamp(item?.startedAt);
      if (!startedAt || !TASK_ID_RE.test(item?.id || '') || !RUN_KINDS.has(item?.kind)) {
        coverage.invalidRecords++;
        continue;
      }
      const runId = insightsRunId(item.id, startedAt);
      if (runs.has(runId)) continue;
      const signalled = typeof item.signal === 'string' && item.signal.length > 0;
      const exitCode = Number.isSafeInteger(item.exitCode) ? item.exitCode : null;
      // History entries omit the PID and can describe claims that recovery
      // marked interrupted. A known process exit still establishes a start.
      const recordedPid = Number.isSafeInteger(item.pid) && item.pid > 0;
      const recordedExit = item.status === 'exited' && (exitCode !== null || signalled);
      if (!recordedPid && !recordedExit) {
        coverage.unverifiedRunRecords++;
        continue;
      }
      runs.add(runId);
      if (!add('run_started', item.id, startedAt, runId + ':start', { kind: item.kind }, runId)) continue;
      coverage.runs++;
      if (item.kind === 'reviewer') coverage.reviewerRuns++;
      const endedAt = historyStamp(item.endedAt);
      if (!endedAt || endedAt < startedAt || !recordedExit) continue;
      const outcome = exitCode === 0 && !signalled ? 'run_finished' : 'run_failed';
      const payload = { kind: item.kind, exitCode, signalled };
      if (add(outcome, item.id, endedAt, runId + ':end', payload, runId)) coverage.completedRunDurations++;
    }
  }
  coverage.candidates = observed.length;

  const ingestion = { inserted: 0, duplicates: 0, dropped: 0 };
  if (!dryRun) {
    for (let i = 0; i < observed.length; i += MAX_BATCH_SIZE) {
      const result = await ingestInsights(projectId, observed.slice(i, i + MAX_BATCH_SIZE), { home });
      ingestion.inserted += result.inserted;
      ingestion.duplicates += result.duplicates;
      ingestion.dropped += result.dropped;
    }
  }
  return { ...coverage, ingestion };
}

module.exports = { importInsightsHistory, historyStamp };
