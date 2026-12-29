'use strict';

const { validReportedTokens } = require('./insights-attribution');

const TOKEN_FIELDS = ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'];
const USAGE = 'observer_usage_reported';
const adapters = new Set(['codex-hook', 'claude-hook', 'kimi-hook']);
const codexModel = /^(?:gpt-[0-9][a-z0-9]{0,9}|codex|o[1-9][0-9]{0,2})(?:[.-][a-z0-9]{1,12}){0,4}$/i;
const claudeModel = /^claude-(?:(?:haiku|opus|sonnet)-[0-9]+(?:[.-][0-9]+){0,3}|[0-9]+(?:[.-][0-9]+)?-(?:haiku|opus|sonnet)(?:-[0-9]{8})?)(?:-latest)?$/i;
const kimiModel = /^(?:kimi-(?:k[0-9]+(?:\.[0-9]+)?|latest|for-coding)|moonshot-v[0-9]+)(?:-(?:instruct|thinking|preview|turbo|[0-9]{4,8}|[0-9]+k)){0,3}$/i;

function observedModel(adapter, value) {
  if (typeof value !== 'string' || value.length > 96) return null;
  if (adapter === 'codex-hook') return codexModel.test(value) ? value : null;
  if (adapter === 'claude-hook' && claudeModel.test(value)) return value;
  return adapters.has(adapter) && kimiModel.test(value) ? value : null;
}

function cleanObserver(type, data) {
  if (!adapters.has(data?.adapter)) return null;
  const { adapter } = data;
  if (type !== USAGE) return { adapter };
  const { sessionHash, counter } = data;
  if (typeof sessionHash !== 'string' || !/^[a-f0-9]{64}$/.test(sessionHash) ||
      !['delta', 'cumulative'].includes(counter)) return null;
  const fields = TOKEN_FIELDS.filter(field => data[field] != null);
  if (!fields.length || fields.some(field => !validReportedTokens(data[field]))) return null;
  const result = { adapter, sessionHash, counter };
  for (const field of fields) result[field] = data[field];
  return result;
}

function sessionId(event) {
  return event.eventType === USAGE ? event.payload.sessionHash : event.sourceRecordId;
}

function directKey(event) {
  return sessionId(event) && JSON.stringify([event.projectId, event.payload.adapter, sessionId(event)]);
}

// A cumulative counter describes one session to date. Without a starting
// reading, it cannot price a slice of a session spanning a report boundary.
function sessionUsage(events, window) {
  const reports = events.filter(row => row.eventType === USAGE);
  const selected = reports.filter(row => row.timestamp >= window.fromMs);
  if (!selected.length) return { tokens: [], conflicts: 0 };
  const conflict = { tokens: [], conflicts: selected.length };
  if (reports.some(row => row.payload.counter !== reports[0].payload.counter)) return conflict;
  if (reports[0].payload.counter === 'delta') return { tokens: selected, conflicts: 0 };
  const payload = {};
  const beginsHere = events.some(row => row.eventType === 'observer_session_started' &&
    row.timestamp >= window.fromMs && row.timestamp <= reports[0].timestamp);
  for (const field of TOKEN_FIELDS) {
    const readings = reports.filter(row => row.payload[field] != null);
    const last = readings.at(-1);
    if (!last || last.timestamp < window.fromMs) continue;
    if (readings.some((row, i) => i && readings[i - 1].payload[field] > row.payload[field])) return conflict;
    const baseline = readings.findLast(row => row.timestamp < window.fromMs);
    if (!baseline && !beginsHere && window.from !== null) continue;
    payload[field] = last.payload[field] - (baseline?.payload[field] ?? 0);
  }
  if (!Object.keys(payload).length) return { tokens: [], conflicts: 0 };
  const models = new Set(selected.map(row => row.model));
  return { tokens: [{ payload, model: models.size === 1 ? selected[0].model : null }], conflicts: 0 };
}

module.exports = { USAGE, TOKEN_FIELDS, cleanObserver, observedModel, directKey, sessionUsage };
