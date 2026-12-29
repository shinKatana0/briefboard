'use strict';

const { TASK_ID_RE } = require('./parser');

const INSIGHTS_ROUTES = new Set([
  '/api/insights',
  '/api/insights/task',
  '/api/insights/export.json',
  '/api/insights/export.csv',
]);
const REPORT_DAYS = new Set(['today', '7', '30', '90', 'all']);
const PROJECT_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MAX_REPORT_RECORDS = 5000;
const DAY_MS = 86_400_000;

function reportOptions(url) {
  const { searchParams } = url;
  const isTask = url.pathname === '/api/insights/task';
  const validKeys = isTask ? ['days', 'project', 'task'] : ['days', 'project'];
  for (const key of searchParams.keys()) {
    if (!validKeys.includes(key) || searchParams.getAll(key).length > 1) return null;
  }
  const days = searchParams.get('days') ?? '30';
  const projectId = searchParams.get('project');
  const taskId = searchParams.get('task');
  if (!REPORT_DAYS.has(days) || (projectId !== null && !PROJECT_ID.test(projectId)) ||
      (isTask && (!projectId || !TASK_ID_RE.test(taskId || '')))) return null;
  const now = Date.now();
  const start = days === 'today' ? new Date(now).setHours(0, 0, 0, 0) : now - Number(days) * DAY_MS;
  return {
    ...(days === 'all' ? {} : { from: new Date(start).toISOString() }),
    to: new Date(now + 1).toISOString(),
    ...(projectId ? { projectId: projectId.toLowerCase() } : {}),
    ...(taskId ? { taskId } : {}),
  };
}

function healthView(health) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const validStamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value);
  return {
    records: count(health?.records),
    logicalBytes: count(health?.logicalBytes),
    malformed: count(health?.malformed),
    dropped: count(health?.dropped),
    uncommitted: count(health?.uncommitted),
    lastIngestedAt: validStamp(health?.lastIngestedAt) ? health.lastIngestedAt : null,
    truncated: health?.truncated === true,
    collectorError: Boolean(health?.lastError),
    retentionDays: count(health?.policy?.retentionDays),
    maxBytes: count(health?.policy?.maxBytes),
  };
}

async function insightsResponse(url, { projectRoot, projectName } = {}) {
  const options = reportOptions(url);
  if (!options) return { status: 400, body: { error: 'invalid-insights-query' } };
  const { readInsights, listInsightsProjects, getEnrollment } = require('./insights');
  const { summarizeInsights, inspectInsightsTask, exportInsightsJson, exportInsightsCsv, csvCell } = require('./insights-metrics');

  const { events, health } = await readInsights({ projectId: options.projectId, limit: MAX_REPORT_RECORDS });
  const collector = healthView(health);
  if (url.pathname === '/api/insights/export.csv') {
    // The aggregate CSV uses only canonical dates, numeric values and fixed
    // aliases, so no field contains a line break. Keep the collector coverage in
    // the downloaded file, independently of the HTTP response headers.
    const columns = ['truncated', 'collectorError', 'dropped', 'malformed', 'uncommitted', 'records'];
    const names = ['collector_truncated', 'collector_error', 'collector_dropped',
      'collector_malformed', 'collector_uncommitted', 'collector_scanned_records'];
    const rows = exportInsightsCsv(events, options).trimEnd().split('\r\n');
    const body = rows.map((row, index) => row + ',' + (index ? columns.map(name => collector[name]) : names)
      .map(csvCell).join(',')).join('\r\n') + '\r\n';
    return { status: 200, body, filename: 'briefboard-insights.csv', collector };
  }
  if (url.pathname === '/api/insights/export.json') {
    return {
      status: 200,
      body: { ...exportInsightsJson(events, options), collector },
      filename: 'briefboard-insights.json',
    };
  }
  if (url.pathname === '/api/insights/task') {
    return { status: 200, body: { ...inspectInsightsTask(events, options), collector } };
  }
  const [registered, enrolled] = await Promise.all([listInsightsProjects(), getEnrollment(projectRoot)]);
  const currentProject = enrolled?.projectId && PROJECT_ID.test(enrolled.projectId) ? enrolled.projectId : null;
  return {
    status: 200,
    body: {
      sourceActivity: currentProject && (!options.projectId || options.projectId === currentProject)
        ? sourceActivity(events, currentProject, options) : null,
      report: summarizeInsights(events, options),
      collector,
      registered: registered.map(item => item.projectId).filter(id => PROJECT_ID.test(id)),
      currentProject,
      currentProjectName: currentProject && typeof projectName === 'string' ? projectName : null,
    },
  };
}

// Use the report window for event dates, and receipt times for diagnostics.
function sourceActivity(events, projectId, { from, to }) {
  const latest = { observer: null, live: null };
  const declared = new Set();
  for (const { occurredAt, observedAt, projectId: id, source, payload, eventType } of events) {
    if (id !== projectId || occurredAt > to || (from && occurredAt < from)) continue;
    if (source !== 'observer' && source !== 'live') continue;
    if (observedAt > (latest[source] || '')) latest[source] = observedAt;
    if (source === 'live' && eventType === 'run_attributed' && payload.harness) declared.add(payload.harness);
  }
  return { ...latest, declared: [...declared].sort() };
}

module.exports = { INSIGHTS_ROUTES, insightsResponse };
