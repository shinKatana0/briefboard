'use strict';

const { cleanManagedAttribution } = require('./insights-attribution');
const { USAGE, TOKEN_FIELDS, cleanObserver, observedModel, directKey, sessionUsage } = require('./insights-usage');

const SCHEMA_VERSION = 1;
const MAX_REPORT_EVENTS = 100000;
const MAX_SIGNALS = 100;
const LIVE = 'live';
const HISTORICAL = 'historical';
const OBSERVER = 'observer';
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TASK_EVENTS = new Set([
  'task_created', 'task_briefed', 'task_ready', 'task_started', 'task_blocked', 'task_resumed',
  'task_completed', 'task_cancelled', 'task_reopened', 'task_status_changed', 'task_snapshot',
]);
const RUN_EVENTS = new Set(['run_started', 'run_finished', 'run_failed', 'run_cancelled', 'run_timed_out']);
const REVIEW_EVENTS = new Set(['review_passed', 'review_changes_required', 'review_rejected']);
const INTERVENTION_EVENTS = new Set(['human_input_received', 'approval_granted', 'approval_denied', 'manual_intervention']);
const TOKEN_EVENTS = new Set(['usage_reported', 'token_usage_reported']);
const OBSERVER_EVENTS = new Set([
  'observer_session_started', 'observer_session_ended', USAGE,
]);
const EVENT_TYPES = new Set([
  ...TASK_EVENTS, ...RUN_EVENTS, ...REVIEW_EVENTS, ...INTERVENTION_EVENTS, ...OBSERVER_EVENTS,
  'worker_started', 'worker_finished', 'retry_started', 'review_requested', 'review_started',
  'review_criterion_recorded',
  'rework_started', 'rework_finished', 'validation_started', 'validation_completed',
  'integration_completed', 'integration_reachability_observed', 'release_recorded', 'human_input_requested', 'approval_requested',
  'usage_reported', 'token_usage_reported', 'cost_reported', 'storage_snapshot_observed',
  'run_attributed',
]);
const STATUSES = new Set(['backlog', 'open', 'ready', 'in_progress', 'review', 'done', 'cancelled']);
const RUN_KINDS = new Set(['briefing', 'worker', 'reviewer', 'orchestrator']);
const OUTCOMES = new Set(['passed', 'failed', 'cancelled', 'timed_out']);
const PROVIDERS = new Set(['codex', 'openai', 'openai-compatible', 'claude', 'claude-code', 'local']);
const COST_KINDS = new Set(['actual', 'api-equivalent', 'subscription-allocation']);
const SIGNAL_RULES = Object.freeze({
  'repeated-review-changes': 3,
  'repeated-run-timeouts': 2,
  'multiple-runs-without-recorded-integration': 4,
  'repeated-recorded-human-interventions': 3,
});
const SIGNAL_INVESTIGATION = Object.freeze({
  'repeated-review-changes': 'inspect-review-findings',
  'repeated-run-timeouts': 'inspect-timeout-reasons',
  'multiple-runs-without-recorded-integration': 'check-delivery-coverage-and-run-outcomes',
  'repeated-recorded-human-interventions': 'inspect-decision-boundaries',
});

function parseUtc(value) {
  if (typeof value !== 'string' || !UTC.test(value)) return NaN;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value ? timestamp : NaN;
}

function getWindow(from, to) {
  const fromMs = from == null ? -Infinity : parseUtc(from);
  const toMs = to == null ? Infinity : parseUtc(to);
  if (!(fromMs < toMs)) throw new RangeError('Invalid Insights window');
  return { from: from ?? null, to: to ?? null, fromMs, toMs };
}

function getId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? value : null;
}

function boundedInteger(value, maximum) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : null;
}

function enumValue(value, allowed) {
  return allowed.has(value) ? value : null;
}

function safePayload(type, raw) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (OBSERVER_EVENTS.has(type)) {
    return cleanObserver(type, data);
  }
  if (type === 'review_requested' && data.dispatch === 'started') return { dispatch: 'started' };
  if (TASK_EVENTS.has(type) || type === 'review_requested' || type === 'review_changes_required') {
    return {
      fromStatus: enumValue(data.fromStatus, STATUSES),
      toStatus: enumValue(data.toStatus, STATUSES),
      status: enumValue(data.status, STATUSES),
    };
  }
  if (RUN_EVENTS.has(type)) {
    return {
      kind: enumValue(data.kind, RUN_KINDS),
      exitCode: Number.isSafeInteger(data.exitCode) ? data.exitCode : null,
      signalled: typeof data.signalled === 'boolean' ? data.signalled : null,
    };
  }
  if (type === 'run_attributed') return cleanManagedAttribution(data);
  if (type === 'validation_completed') return { outcome: enumValue(data.outcome, OUTCOMES) };
  if (type === 'review_criterion_recorded') return {
    reviewRecord: boundedInteger(data.reviewRecord, Number.MAX_SAFE_INTEGER),
    criterion: boundedInteger(data.criterion, Number.MAX_SAFE_INTEGER),
    verdict: ['satisfied', 'not-satisfied', 'insufficient-evidence'].includes(data.verdict) ? data.verdict : null,
    evidenceReferences: boundedInteger(data.evidenceReferences, Number.MAX_SAFE_INTEGER),
  };
  if (type === 'integration_reachability_observed') return {
    verification: data.verification === 'task-branch-reachable' ? data.verification : null,
  };
  if (TOKEN_EVENTS.has(type)) {
    const fields = Object.fromEntries(TOKEN_FIELDS.map(field => [field, boundedInteger(data[field], 10000000000)]));
    return data.provenance === 'configured-session-counter' ? { ...fields, provenance: data.provenance } : fields;
  }
  if (type === 'cost_reported') {
    return {
      kind: enumValue(data.kind, COST_KINDS),
      currency: typeof data.currency === 'string' && /^[A-Z]{3}$/.test(data.currency) ? data.currency : null,
      amountMicros: boundedInteger(data.amountMicros, 10000000000),
      pricingEffectiveAt: Number.isFinite(parseUtc(data.pricingEffectiveAt)) ? data.pricingEffectiveAt : null,
      pricingSource: data.pricingSource === 'owner-config' ? data.pricingSource : null,
    };
  }
  if (type === 'storage_snapshot_observed') {
    return {
      logicalBytes: typeof data.logicalBytes === 'string' && /^(?:0|[1-9][0-9]{0,31})$/.test(data.logicalBytes) ? data.logicalBytes : null,
      complete: typeof data.complete === 'boolean' ? data.complete : null,
    };
  }
  return {};
}

function normalize(events, options) {
  if (!Array.isArray(events) || events.length > MAX_REPORT_EVENTS) throw new RangeError('Insights report observation limit exceeded');
  const window = getWindow(options.from, options.to);
  if (options.projectId != null && !getId(options.projectId)) throw new RangeError('Invalid Insights project');
  const observations = [];
  const seen = new Set();
  const excluded = { invalidTimestamps: 0, invalidRecords: 0, duplicateEvents: 0, unsupportedEvents: 0 };
  for (const raw of events) {
    if (options.projectId != null && raw?.projectId !== options.projectId) continue;
    if (!raw || !getId(raw.projectId) || !getId(raw.eventId) ||
        (raw.source !== LIVE && raw.source !== HISTORICAL && raw.source !== OBSERVER)) {
      excluded.invalidRecords += 1;
      continue;
    }
    if (raw.schemaVersion !== SCHEMA_VERSION || !EVENT_TYPES.has(raw.eventType)) {
      excluded.unsupportedEvents += 1;
      continue;
    }
    if ((raw.source === OBSERVER) !== OBSERVER_EVENTS.has(raw.eventType) ||
        (raw.source === OBSERVER && (raw.taskId != null || raw.runId != null))) {
      excluded.invalidRecords += 1;
      continue;
    }
    const timestamp = parseUtc(raw.occurredAt);
    const observedAt = parseUtc(raw.observedAt);
    if (!Number.isFinite(timestamp) || !Number.isFinite(observedAt)) {
      excluded.invalidTimestamps += 1;
      continue;
    }
    const key = JSON.stringify([raw.projectId, raw.eventId]);
    if (seen.has(key)) {
      excluded.duplicateEvents += 1;
      continue;
    }
    const payload = safePayload(raw.eventType, raw.payload);
    const sourceRecordId = typeof raw.sourceRecordId === 'string' && /^[a-f0-9]{64}$/.test(raw.sourceRecordId) ? raw.sourceRecordId : null;
    if (raw.source === OBSERVER && (!payload || !sourceRecordId)) {
      excluded.invalidRecords += 1;
      continue;
    }
    if (raw.source === OBSERVER) {
      const delivery = JSON.stringify([raw.projectId, raw.eventType, payload.adapter, sourceRecordId]);
      if (seen.has(delivery)) {
        excluded.duplicateEvents++;
        continue;
      }
      seen.add(delivery);
    }
    seen.add(key);
    if (timestamp >= window.toMs) continue;
    observations.push({
      eventId: raw.eventId,
      eventType: raw.eventType,
      projectId: raw.projectId,
      taskId: getId(raw.taskId),
      runId: getId(raw.runId),
      source: raw.source,
      sourceRecordId,
      occurredAt: raw.occurredAt,
      observedAt: raw.observedAt,
      provider: enumValue(raw.provider, PROVIDERS),
      model: raw.source === OBSERVER ? observedModel(payload.adapter, raw.model) : getId(raw.model),
      payload,
      timestamp,
    });
  }
  observations.sort((left, right) => left.timestamp - right.timestamp);
  return { window, observations, excluded };
}

function groupBy(items, select) {
  const groups = new Map();
  for (const item of items) {
    const key = select(item);
    if (key === null) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

function taskKey(event) {
  return event.taskId == null ? null : JSON.stringify([event.projectId, event.taskId]);
}

function runKey(event) {
  return event.runId == null ? null : JSON.stringify([event.projectId, event.runId]);
}

function rowsOfType(events, type) {
  return events.filter(event => event.eventType === type);
}

function countTasks(events, type) {
  return new Set(rowsOfType(events, type).map(taskKey).filter(key => key !== null)).size;
}

function rate(numerator, denominator) {
  return { value: denominator ? numerator / denominator : null, numerator, denominator };
}

function durationStats(values, eligible) {
  const sorted = values.sort((a, b) => a - b);
  const count = sorted.length;
  const quantile = p => count ? sorted[Math.ceil(p * count) - 1] : null;
  const middle = Math.floor(count / 2);
  const medianMs = count ? (sorted[middle] + sorted[Math.floor((count - 1) / 2)]) / 2 : null;
  return { sampleCount: count, eligible, medianMs, p90Ms: quantile(0.9), p95Ms: quantile(0.95) };
}

function coveredEvents(events, window) {
  return events.filter(event => event.timestamp >= window.fromMs);
}

function eventCoverage(rows) {
  const live = rows.filter(event => event.source === LIVE).length;
  const direct = rows.filter(event => event.source === OBSERVER).length;
  return {
    events: rows.length,
    projects: new Set(rows.map(event => event.projectId)).size,
    tasks: new Set(rows.map(taskKey).filter(key => key !== null)).size,
    live,
    historical: rows.length - live - direct,
    direct,
    earliest: rows.at(0)?.occurredAt ?? null,
    latest: rows.at(-1)?.occurredAt ?? null,
    unassociatedTaskEvents: rows.filter(event => TASK_EVENTS.has(event.eventType) && event.taskId === null).length,
    observationsComplete: null,
  };
}

function observerStats(rows, window) {
  const started = rowsOfType(rows, 'observer_session_started');
  const ended = coveredEvents(rowsOfType(rows, 'observer_session_ended'), window);
  const startsInWindow = coveredEvents(started, window);
  const startTimes = new Map(started.filter(directKey).map((event) => [directKey(event), event.timestamp]));
  const spans = [];
  for (const end of ended) {
    const start = startTimes.get(directKey(end));
    if (start !== undefined && end.timestamp >= start) spans.push(end.timestamp - start);
  }
  return {
    started: startsInWindow.length,
    ended: ended.length,
    knownModelObservations: [...startsInWindow, ...ended].filter((event) => event.model !== null).length,
    observedSessionWindow: durationStats(spans, ended.length),
  };
}

function weekOf(event) {
  const date = new Date(event.timestamp);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

function observedCompletions(events, period) {
  const groups = new Map();
  for (const event of events) {
    const key = taskKey(event);
    if (key === null) continue;
    const start = period(event);
    if (!groups.has(start)) groups.set(start, new Set());
    groups.get(start).add(key);
  }
  return Array.from(groups, ([start, tasks]) => ({ start, count: tasks.size }));
}

function reviewStats(tasks, window) {
  const first = [];
  const waiting = [];
  let totalVerdicts = 0;
  let passedVerdictObserved = false;
  for (const rows of tasks.values()) {
    const verdicts = rows.filter(event => REVIEW_EVENTS.has(event.eventType));
    const firstVerdict = verdicts[0];
    if (firstVerdict?.timestamp >= window.fromMs) first.push(firstVerdict);
    const inWindow = coveredEvents(verdicts, window);
    totalVerdicts += inWindow.length;
    passedVerdictObserved ||= inWindow.some(event => event.eventType === 'review_passed');
    let pending = null;
    let requests = 0;
    for (const row of rows) {
      if (row.eventType === 'review_requested') {
        pending = row;
        requests += 1;
      } else if (REVIEW_EVENTS.has(row.eventType)) {
        if (row.timestamp >= window.fromMs && requests === 1) waiting.push(row.timestamp - pending.timestamp);
        pending = null;
        requests = 0;
      }
    }
  }
  const acceptance = rate(first.filter(event => event.eventType === 'review_passed').length, first.length);
  return {
    firstObservedReviewAcceptance: { ...acceptance, value: passedVerdictObserved ? acceptance.value : null },
    reviewWait: durationStats(waiting, totalVerdicts),
  };
}

function deliveryStats(events, tasks, window) {
  const lead = [];
  const cycle = [];
  const runCounts = [];
  let completed = 0;
  let reopenedAfterCompletion = 0;
  for (const rows of tasks.values()) {
    const end = rows.find(row => row.eventType === 'task_completed' && row.timestamp >= window.fromMs);
    if (!end) continue;
    completed += 1;
    if (rows.some(row => row.eventType === 'task_reopened' && row.timestamp > end.timestamp)) reopenedAfterCompletion += 1;
    const prior = rows.filter(row => row.timestamp <= end.timestamp);
    const createdAt = prior.find(row => row.eventType === 'task_created')?.timestamp;
    const startedAt = prior.find(row => row.eventType === 'task_started' ||
      (row.eventType === 'run_started' && row.runId !== null && row.payload.kind === 'worker'))?.timestamp;
    if (createdAt != null) lead.push(end.timestamp - createdAt);
    if (startedAt != null) cycle.push(end.timestamp - startedAt);
    const runIds = prior.filter(row => row.eventType === 'run_started' && row.runId != null).map(row => row.runId);
    if (runIds.length) runCounts.push(new Set(runIds).size);
  }
  const completions = rowsOfType(events, 'task_completed');
  return {
    created: countTasks(events, 'task_created'),
    completed,
    integrated: countTasks(events, 'integration_completed') || null,
    integrationReachabilityObserved: countTasks(events, 'integration_reachability_observed'),
    cancelled: countTasks(events, 'task_cancelled'),
    blocked: countTasks(events, 'task_blocked'),
    reopened: countTasks(events, 'task_reopened'),
    observedReopenedCompletionRate: rate(reopenedAfterCompletion, completed),
    leadTime: durationStats(lead, completed),
    cycleTime: durationStats(cycle, completed),
    observedRunsPerCompletedTask: rate(runCounts.reduce((sum, count) => sum + count, 0), runCounts.length),
    dailyObservedCompletions: observedCompletions(completions, event => event.occurredAt.slice(0, 10)),
    weeklyObservedCompletions: observedCompletions(completions, weekOf),
    monthlyObservedCompletions: observedCompletions(completions, event => event.occurredAt.slice(0, 7) + '-01'),
  };
}

function intervalUnion(intervals) {
  intervals.sort((a, b) => a.from - b.from);
  if (!intervals.length) return 0;
  let { from, to } = intervals[0];
  let total = 0;
  for (const interval of intervals) {
    if (interval.from > to) {
      total += to - from;
      from = interval.from;
    }
    to = Math.max(interval.to, to);
  }
  return total + to - from;
}

function distinctRunFacts(rows) {
  // A live event and its imported session record carry different provenance.
  const facts = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.eventType, row.timestamp, row.taskId, row.payload]);
    if (!facts.has(key) || row.source === LIVE) facts.set(key, row);
  }
  return [...facts.values()];
}

function runOutcomes(rows) {
  const starts = rowsOfType(rows, 'run_started');
  const terminals = rows.filter(event => event.eventType !== 'run_started');
  const [start] = starts;
  const [end] = terminals;
  const conflict = start && end && (start.taskId !== end.taskId || start.payload.kind !== end.payload.kind);
  return { start, end, ambiguous: starts.length > 1 || terminals.length > 1 || Boolean(conflict) };
}

function attemptBucket(value) {
  return { value, attempts: 0, started: 0, finished: 0, failed: 0, cancelled: 0, timedOut: 0,
    durationMs: null, durationSamples: 0, reportedTotalTokens: null, tokenSamples: 0 };
}

function addAttempt(bucket, attempt) {
  bucket.attempts++;
  if (attempt.started) bucket.started++;
  if (attempt.terminal) bucket[attempt.terminal]++;
  if (attempt.duration !== null) {
    bucket.durationMs = (bucket.durationMs ?? 0) + attempt.duration;
    bucket.durationSamples++;
  }
  if (attempt.totalTokens !== null) {
    bucket.reportedTotalTokens = (bucket.reportedTotalTokens ?? 0) + attempt.totalTokens;
    bucket.tokenSamples++;
  }
}

function managedAttemptStats(events, window, sessions) {
  const properties = { byHarness: 'harness', byProvider: 'provider', byModel: 'model', byRole: 'role', byTaskType: 'taskType' };
  const dimensions = Object.fromEntries(Object.keys(properties).map(key => [key, new Map()]));
  const totals = attemptBucket(null);
  delete totals.value;
  const coverage = { ambiguousRuns: 0, missingLaunchMetadata: 0, conflictingLaunchMetadata: 0, conflictingUsage: 0 };
  const related = events.filter(row => RUN_EVENTS.has(row.eventType) || row.eventType === 'run_attributed' ||
    (row.eventType === 'token_usage_reported' && row.payload.provenance === 'configured-session-counter'));
  const outcomes = { run_finished: 'finished', run_failed: 'failed', run_cancelled: 'cancelled', run_timed_out: 'timedOut' };
  for (const observations of groupBy(related, runKey).values()) {
    const lifecycle = observations.filter(row => RUN_EVENTS.has(row.eventType));
    if (!lifecycle.some(row => row.timestamp >= window.fromMs)) continue;
    const { start, end, ambiguous } = runOutcomes(distinctRunFacts(lifecycle));
    if (ambiguous) { coverage.ambiguousRuns++; continue; }
    const kind = start?.payload.kind ?? end?.payload.kind;
    // The board uses the orchestrator template when dispatching a review. An
    // older imported orchestrator entry alone cannot prove that launch role.
    const liveStart = start && lifecycle.some(row => row.eventType === 'run_started' && row.source === LIVE &&
      row.timestamp === start.timestamp && row.taskId === start.taskId);
    const expectedRole = kind === 'orchestrator' && liveStart ? 'reviewer' :
      ['briefing', 'worker', 'reviewer'].includes(kind) ? kind : null;
    const attributes = new Map(observations.filter(row => start && row.eventType === 'run_attributed' && row.source === LIVE &&
      row.taskId === start?.taskId && row.timestamp === start.timestamp && row.payload.role === expectedRole)
      .map(row => [JSON.stringify(row.payload), row.payload]));
    const attribution = attributes.size === 1 ? attributes.values().next().value : { role: expectedRole };
    if (attributes.size > 1) coverage.conflictingLaunchMetadata++;
    if (!attribution.provider || !attribution.model || !attribution.harness) coverage.missingLaunchMetadata++;
    const terminal = end?.timestamp >= window.fromMs ? outcomes[end.eventType] : null;
    const duration = terminal && start && start.timestamp <= end.timestamp ? end.timestamp - start.timestamp : null;
    const totalsReported = new Set(terminal ? observations.filter(row => row.eventType === 'token_usage_reported' &&
      row.source === LIVE && row.taskId === end.taskId && row.timestamp === end.timestamp && row.payload.totalTokens !== null)
      .map(row => row.payload.totalTokens) : []);
    if (totalsReported.size > 1) coverage.conflictingUsage++;
    const attempt = { started: start?.timestamp >= window.fromMs, terminal, duration,
      totalTokens: totalsReported.size === 1 ? totalsReported.values().next().value : null };
    if (sessions) {
      const client = attribution.harness === 'claude-code' ? 'claude' :
        attribution.harness === 'kimi-cli' ? 'kimi' : attribution.harness ?? null;
      sessions.push({
        mode: 'managed', source: 'managed', client, projectId: observations[0].projectId,
        provider: attribution.provider ?? null, model: attribution.model ?? null,
        provenance: attribution.model ? 'owner-declared' : 'unknown',
        duration, totalTokens: attempt.totalTokens,
        events: coveredEvents([start, end].filter(Boolean), window),
      });
    }
    addAttempt(totals, attempt);
    for (const [dimension, property] of Object.entries(properties)) {
      const value = attribution[property] ?? null;
      const buckets = dimensions[dimension];
      if (!buckets.has(value)) buckets.set(value, attemptBucket(value));
      addAttempt(buckets.get(value), attempt);
    }
  }
  return { ...totals, coverage, ...Object.fromEntries(Object.entries(dimensions).map(([key, rows]) => [key, [...rows.values()]])) };
}

function executionStats(allRows, window) {
  const intervals = [];
  const totals = { started: 0, finished: 0, failed: 0, cancelled: 0, timedOut: 0 };
  const completedTasks = new Set(rowsOfType(allRows, 'task_completed').map(taskKey).filter(key => key !== null));
  let unmatchedTerminals = 0;
  let ambiguousRuns = 0;
  const runRows = allRows.filter(event => RUN_EVENTS.has(event.eventType));
  const runGroups = groupBy(runRows, runKey);
  for (const rows of runGroups.values()) {
    const { start, end, ambiguous } = runOutcomes(distinctRunFacts(rows));
    if (ambiguous) {
      if (coveredEvents(rows, window).length) ambiguousRuns += 1;
      continue;
    }
    if (start?.timestamp >= window.fromMs) totals.started += 1;
    if (!(end?.timestamp >= window.fromMs)) continue;
    if (end.eventType === 'run_finished') totals.finished += 1;
    if (end.eventType === 'run_failed') totals.failed += 1;
    if (end.eventType === 'run_cancelled') totals.cancelled += 1;
    if (end.eventType === 'run_timed_out') totals.timedOut += 1;
    if (start && start.timestamp <= end.timestamp) {
      intervals.push({
        from: Math.max(start.timestamp, window.fromMs), to: end.timestamp,
        kind: start.payload.kind, taskKey: taskKey(start),
      });
    } else {
      unmatchedTerminals += 1;
    }
  }
  const terminalCount = totals.finished + totals.failed + totals.cancelled + totals.timedOut;
  const effortOf = items => items.length ? items.reduce((sum, row) => sum + row.to - row.from, 0) : null;
  const reviewerEffortMs = effortOf(intervals.filter(row => row.kind === 'reviewer'));
  const workerEffortMs = effortOf(intervals.filter(row => row.kind === 'worker'));
  const noObservedCompletion = intervals.filter(row => row.taskKey !== null && !completedTasks.has(row.taskKey));
  return {
    ...totals,
    timeoutRate: rate(totals.timedOut, terminalCount),
    effortMs: effortOf(intervals),
    activeWallMs: intervals.length ? intervalUnion(intervals) : null,
    pairedRuns: intervals.length,
    unmatchedTerminals,
    ambiguousRuns,
    missingRunId: coveredEvents(runRows, window).filter(row => row.runId === null).length,
    reviewerEffortMs, workerEffortMs,
    reviewToWorkerEffortRatio: workerEffortMs > 0 && reviewerEffortMs !== null ? reviewerEffortMs / workerEffortMs : null,
    effortWithoutObservedCompletionMs: effortOf(noObservedCompletion),
    pairedRunsWithoutObservedCompletion: noObservedCompletion.length,
  };
}

function usageStats(events, direct) {
  const tokenReports = events.filter(event => TOKEN_EVENTS.has(event.eventType));
  const sourceKey = event => JSON.stringify([event.projectId, event.sourceRecordId ?? event.eventId]);
  const tokens = [];
  let conflictingTokenReports = 0;
  for (const group of groupBy(tokenReports, sourceKey).values()) {
    const [first] = group;
    if (group.every(row => JSON.stringify(row.payload) === JSON.stringify(first.payload) &&
        row.provider === first.provider && row.model === first.model)) {
      tokens.push(first);
    } else {
      conflictingTokenReports += group.length;
    }
  }
  for (const session of direct) {
    for (const token of session.tokens) tokens.push(token);
    conflictingTokenReports += session.conflicts;
  }
  const costs = rowsOfType(events, 'cost_reported').filter(({ payload }) => payload.kind !== null &&
    payload.currency !== null && payload.amountMicros !== null &&
    (payload.kind !== 'api-equivalent' || (payload.pricingSource !== null && payload.pricingEffectiveAt !== null)));
  const uniqueCosts = [];
  let conflictingCostReports = 0;
  for (const group of groupBy(costs, event => JSON.stringify([sourceKey(event), event.payload.kind])).values()) {
    const [first] = group;
    if (group.every(row => JSON.stringify(row.payload) === JSON.stringify(first.payload))) {
      uniqueCosts.push(first);
    } else {
      conflictingCostReports += group.length;
    }
  }
  const totals = {};
  for (const field of TOKEN_FIELDS) {
    const values = tokens.map(row => row.payload[field]).filter(value => value != null);
    totals[field] = { value: values.length ? values.reduce((sum, value) => sum + value, 0) : null, samples: values.length };
  }
  const byKind = groupBy(uniqueCosts, event => JSON.stringify([event.payload.kind, event.payload.currency]));
  const amounts = [];
  for (const group of byKind.values()) {
    const { kind, currency } = group[0].payload;
    amounts.push({ kind, currency, amountMicros: group.reduce((sum, row) => sum + row.payload.amountMicros, 0), samples: group.length });
  }
  const models = new Set(tokens.map(row => row.model).filter(Boolean));
  return {
    totals, costs: amounts, models: models.size,
    tokenReports: tokens.length, costReports: uniqueCosts.length,
    conflictingTokenReports, conflictingCostReports,
  };
}

function groupMetrics(rows, window, sessions) {
  const events = coveredEvents(rows, window);
  const tasks = groupBy(rows, taskKey);
  const delivery = deliveryStats(events, tasks, window);
  const managedAttempts = managedAttemptStats(rows, window, sessions);
  const direct = [];
  for (const history of groupBy(rows.filter(row => row.source === OBSERVER), directKey).values()) {
    const selected = coveredEvents(history, window);
    if (!selected.length) continue;
    const usage = sessionUsage(history, window);
    direct.push(usage);
    if (!sessions) continue;
    const start = history.find(row => row.eventType === 'observer_session_started');
    const end = selected.find(row => row.eventType === 'observer_session_ended');
    const client = history[0].payload.adapter.slice(0, -5);
    const models = new Set(history.map(row => row.model).filter(Boolean));
    const totals = usage.tokens.map(row => row.payload.totalTokens).filter(value => value != null);
    sessions.push({
      mode: 'direct', source: client, client, projectId: history[0].projectId, provider: null,
      model: models.size === 1 ? models.values().next().value : null,
      provenance: models.size === 1 ? 'observed' : 'unknown',
      duration: start && end && end.timestamp >= start.timestamp ? end.timestamp - start.timestamp : null,
      totalTokens: totals.length ? totals.reduce((sum, value) => sum + value, 0) : null,
      events: selected,
    });
  }
  const reviewPassed = rowsOfType(events, 'review_passed').length;
  const changesRequired = rowsOfType(events, 'review_changes_required').length;
  const reviewRejected = rowsOfType(events, 'review_rejected').length;
  const reviewVerdicts = reviewPassed + changesRequired + reviewRejected;
  const validations = rowsOfType(events, 'validation_completed').filter(event => event.payload.outcome !== null);
  const interventions = events.filter(event => INTERVENTION_EVENTS.has(event.eventType));
  const completed = new Set(rowsOfType(events, 'task_completed').map(taskKey).filter(key => key !== null));
  const completedTaskVerdicts = events.filter(event => completed.has(taskKey(event)) && REVIEW_EVENTS.has(event.eventType));
  const intervenedOnCompleted = interventions.filter(event => completed.has(taskKey(event))).length;
  const coverage = eventCoverage(events);
  const storage = coverage.projects === 1 ? rowsOfType(events, 'storage_snapshot_observed').at(-1) : null;
  return {
    coverage,
    delivery,
    managedAttempts,
    quality: {
      reviewRequests: rowsOfType(events, 'review_requested').length,
      recordedReviewCriteria: rowsOfType(events, 'review_criterion_recorded').length,
      reviewVerdicts, reviewPassed, changesRequired, reviewRejected,
      ...reviewStats(tasks, window),
      changesRequiredRate: rate(changesRequired, reviewVerdicts),
      recordedReviewsPerCompletedTask: rate(completedTaskVerdicts.length, completed.size),
      reworkCycles: changesRequired,
      validations: validations.length,
      validationFailureRate: rate(validations.filter(event => event.payload.outcome === 'failed').length, validations.length),
    },
    execution: executionStats(rows, window),
    directExecution: observerStats(rows, window),
    human: {
      recordedInterventions: interventions.length,
      recordedInputRequests: rowsOfType(events, 'human_input_requested').length,
      recordedApprovalRequests: rowsOfType(events, 'approval_requested').length,
      recordedInterventionsPerCompletedTask: rate(intervenedOnCompleted, completed.size),
      interventionCoverage: null,
      completedWithoutIntervention: null,
    },
    usage: usageStats(events, direct),
    resources: { latestStorage: storage ? { at: storage.occurredAt, ...storage.payload } : null },
  };
}

function collectSignals(events, rules) {
  if (rules == null) return collectSignals(events, SIGNAL_RULES);
  const thresholds = {};
  for (const [rule, fallback] of Object.entries(SIGNAL_RULES)) {
    const value = rules[rule] ?? fallback;
    if (!Number.isSafeInteger(value) || value < 0 || value > 1000) throw new RangeError('Invalid Insights signal threshold');
    thresholds[rule] = value;
  }
  const results = [];
  const runEvidence = [];
  for (const rows of groupBy(events.filter(event => RUN_EVENTS.has(event.eventType)), runKey).values()) {
    const { start, end, ambiguous } = runOutcomes(distinctRunFacts(rows));
    if (!ambiguous) {
      if (start) runEvidence.push(start);
      if (end?.eventType === 'run_timed_out') runEvidence.push(end);
    }
  }
  const runsByTask = groupBy(runEvidence, taskKey);
  for (const rows of groupBy(events, taskKey).values()) {
    const { projectId, taskId } = rows[0];
    const runs = runsByTask.get(taskKey(rows[0])) ?? [];
    const evidence = {
      'repeated-review-changes': rowsOfType(rows, 'review_changes_required'),
      'repeated-run-timeouts': rowsOfType(runs, 'run_timed_out'),
      'multiple-runs-without-recorded-integration': rows.some(row => row.eventType === 'integration_completed') ? [] : rowsOfType(runs, 'run_started'),
      'repeated-recorded-human-interventions': rows.filter(row => INTERVENTION_EVENTS.has(row.eventType)),
    };
    for (const [rule, supporting] of Object.entries(evidence)) {
      if (results.length >= MAX_SIGNALS) return results;
      const threshold = thresholds[rule];
      if (threshold > 0 && supporting.length >= threshold) {
        results.push({
          rule, projectId, taskId, threshold, observations: supporting.length,
          eventIds: supporting.slice(0, 10).map(event => event.eventId),
          runIds: [...new Set(supporting.map(event => event.runId).filter(Boolean))].slice(0, 10),
          coverage: 'recorded-observations-only',
          investigate: SIGNAL_INVESTIGATION[rule],
        });
      }
    }
  }
  return results;
}

function activitySummary(sessions) {
  function breakdown(field) {
    const groups = groupBy(sessions, row => JSON.stringify([row[field], field === 'model' ? row.provenance : null]));
    return Array.from(groups.values(), group => {
      const durations = group.map(row => row.duration).filter(value => value !== null);
      const totals = group.map(row => row.totalTokens).filter(value => value !== null);
      let lastEventAt = null;
      for (const row of group) {
        for (const event of row.events) {
          if (field === 'source' && event.source === HISTORICAL) continue;
          if (!lastEventAt || event.observedAt > lastEventAt) lastEventAt = event.observedAt;
        }
      }
      return {
        value: group[0][field],
        ...(field === 'model' ? { provenance: group[0].provenance } : {}),
        sessions: group.length, paired: durations.length,
        medianDurationMs: durationStats(durations, group.length).medianMs, lastEventAt,
        reportedTotalTokens: totals.length ? totals.reduce((sum, value) => sum + value, 0) : null,
        tokenSamples: totals.length,
      };
    });
  }
  const recent = sessions.flatMap(({ client, mode, projectId, model, events }) =>
    events.map(event => ({ client, mode, projectId, model: event.model ?? model,
      eventType: event.eventType, occurredAt: event.occurredAt })));
  const byProject = breakdown('projectId');
  return {
    sessions: sessions.length, activeProjects: byProject.length,
    incompleteSessions: sessions.filter(row => row.duration === null).length,
    byClient: breakdown('client'), byProvider: breakdown('provider'), byModel: breakdown('model'),
    byProject, byMode: breakdown('mode'), bySource: breakdown('source'),
    recent: recent.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, 10),
  };
}

function reportFrom({ observations, window, excluded }, options) {
  const groups = groupBy(observations, event => event.projectId);
  const sessions = [];
  const portfolio = groupMetrics(observations, window, sessions);
  return {
    schemaVersion: SCHEMA_VERSION,
    window: { from: window.from, to: window.to },
    coverage: { ...portfolio.coverage, ...excluded },
    portfolio,
    activity: activitySummary(sessions),
    projects: Array.from(groups, ([projectId, rows]) => ({ projectId, ...groupMetrics(rows, window) })),
    signals: collectSignals(coveredEvents(observations, window), options.signals),
  };
}

function summarizeInsights(events, options = {}) {
  return reportFrom(normalize(events, options), options);
}

function inspectInsightsTask(events, options = {}) {
  if (!getId(options.projectId) || !getId(options.taskId)) throw new RangeError('Invalid Insights task selection');
  const input = normalize(events, options);
  const rows = input.observations.filter(event => event.taskId === options.taskId);
  const timeline = coveredEvents(rows, input.window);
  return {
    schemaVersion: SCHEMA_VERSION,
    coverage: eventCoverage(timeline),
    metrics: groupMetrics(rows, input.window),
    timeline: timeline.map(({ timestamp, sourceRecordId, ...event }) => event),
  };
}

// Export-local aliases avoid disclosing or making portable hashes of low-entropy task IDs.
function exportAliases() {
  const ids = new Map();
  return (kind, id, projectId = null) => {
    if (id === null) return null;
    const key = JSON.stringify([kind, projectId, id]);
    if (!ids.has(key)) ids.set(key, `${kind}-${ids.size + 1}`);
    return ids.get(key);
  };
}

function exportInsightsJson(events, options = {}) {
  const input = normalize(events, options);
  const report = reportFrom(input, options);
  const alias = exportAliases();
  const redactedProvider = provider => provider?.startsWith('custom:') ? alias('provider', provider) : provider;
  function publicPayload(event) {
    if (event.eventType === USAGE) {
      const { sessionHash, ...fields } = event.payload;
      return fields;
    }
    if (event.eventType === 'run_attributed') return {
      ...event.payload, provider: redactedProvider(event.payload.provider), model: alias('model', event.payload.model),
    };
    return event.payload;
  }
  const observations = coveredEvents(input.observations, input.window).map(event => ({
    event: alias('event', event.eventId, event.projectId),
    project: alias('project', event.projectId),
    task: alias('task', event.taskId, event.projectId),
    run: alias('run', event.runId, event.projectId),
    ...(event.source === OBSERVER ? { observedSession: alias('direct', directKey(event), event.projectId) } : {}),
    eventType: event.eventType,
    occurredAt: event.occurredAt,
    observedAt: event.observedAt,
    source: event.source,
    provider: event.provider,
    model: alias('model', event.model),
    payload: publicPayload(event),
  }));
  const redactedGroup = group => ({
    ...group,
    managedAttempts: { ...group.managedAttempts,
      byProvider: group.managedAttempts.byProvider.map(row => ({ ...row, value: redactedProvider(row.value) })),
      byModel: group.managedAttempts.byModel.map(row => ({ ...row, value: alias('model', row.value) })) },
  });
  return {
    schemaVersion: SCHEMA_VERSION,
    format: 'briefboard-insights-redacted',
    window: report.window,
    coverage: report.coverage,
    portfolio: redactedGroup(report.portfolio),
    projects: report.projects.map(({ projectId, ...group }) => ({ project: alias('project', projectId), ...redactedGroup(group) })),
    signals: report.signals.map(({ projectId, taskId, eventIds, runIds, ...signal }) => ({
      ...signal,
      project: alias('project', projectId),
      task: alias('task', taskId, projectId),
      events: eventIds.map(id => alias('event', id, projectId)),
      runs: runIds.map(id => alias('run', id, projectId)),
    })),
    observations,
  };
}

function csvCell(value) {
  let text = String(value ?? '');
  if (typeof value !== 'number' && /^(?:[\t\r\n]|[\s\p{Cc}\p{Cf}]*[=+@\-\uff1d\uff0b\uff0d\uff20])/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function exportInsightsCsv(events, options = {}) {
  const report = summarizeInsights(events, options);
  const header = ['schema_version', 'group', 'window_start_utc', 'window_end_exclusive_utc', 'observations', 'live', 'historical',
    'invalid_timestamps_in_report_scope', 'unknown_observation_completeness', 'tasks_created', 'tasks_completed',
    'tasks_integrated', 'median_cycle_ms', 'cycle_samples', 'first_observed_review_acceptance', 'review_accepts', 'first_observed_review_sample',
    'recorded_interventions', 'run_effort_ms', 'active_wall_ms', 'paired_runs', 'reported_total_tokens', 'total_token_samples',
    'direct_observations', 'direct_sessions_started', 'direct_sessions_ended', 'direct_session_window_samples',
    'direct_median_session_window_ms', 'input_tokens', 'cached_input_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens'];
  const rows = [header];
  for (const [index, group] of [report.portfolio, ...report.projects].entries()) {
    const { coverage, delivery, execution, quality, human, usage, directExecution } = group;
    const acceptance = quality.firstObservedReviewAcceptance;
    rows.push([
      SCHEMA_VERSION, index ? `project-${index}` : 'portfolio', report.window.from, report.window.to, coverage.events,
      coverage.live, coverage.historical, report.coverage.invalidTimestamps, 'unknown', delivery.created, delivery.completed,
      delivery.integrated, delivery.cycleTime.medianMs, delivery.cycleTime.sampleCount, acceptance.value, acceptance.numerator,
      acceptance.denominator, human.recordedInterventions, execution.effortMs, execution.activeWallMs, execution.pairedRuns,
      usage.totals.totalTokens.value, usage.totals.totalTokens.samples,
      coverage.direct, directExecution.started, directExecution.ended, directExecution.observedSessionWindow.sampleCount,
      directExecution.observedSessionWindow.medianMs,
      usage.totals.inputTokens.value, usage.totals.cachedInputTokens.value, usage.totals.cacheWriteTokens.value,
      usage.totals.outputTokens.value, usage.totals.reasoningTokens.value,
    ]);
  }
  return rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

module.exports = {
  MAX_REPORT_EVENTS,
  summarizeInsights,
  inspectInsightsTask,
  exportInsightsJson,
  exportInsightsCsv,
  csvCell,
};
