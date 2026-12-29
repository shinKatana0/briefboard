'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { addAbortSignal } = require('node:stream');
const { getEnrollment, ingestInsights, verifyInsightsAlias } = require('./insights');
const { knownRoot, allowed } = require('./insights-consent');
const { validReportedTokens } = require('./insights-attribution');

const MAX_HOOK_BYTES = 64 * 1024;
const STDIN_BUDGET_MS = 1500;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const START = {
  codex: ['startup', 'resume', 'clear', 'fork'],
  claude: ['startup', 'resume', 'clear', 'fork'],
  kimi: ['startup', 'resume'],
};
const END = {
  codex: ['other'],
  claude: ['clear', 'resume', 'logout', 'prompt_input_exit', 'other'],
  kimi: ['exit', 'archive'],
};
const COUNTERS = {
  input_tokens: 'inputTokens', output_tokens: 'outputTokens', cached_input_tokens: 'cachedInputTokens',
  cache_write_input_tokens: 'cacheWriteTokens', reasoning_output_tokens: 'reasoningTokens', total_tokens: 'totalTokens',
};

async function readHook(input) {
  if (input.isTTY) return null;
  addAbortSignal(AbortSignal.timeout(STDIN_BUDGET_MS), input);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_HOOK_BYTES) return null;
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } catch {
    return null;
  }
}

function projectKey(value) {
  const key = path.resolve(value);
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

// Never inherit permission across a repository boundary, including the .git
// file in a linked worktree. A second location needs its own enrollment.
async function findRoot(project, home) {
  let dir = await fs.realpath(project);
  if (!(await fs.stat(dir)).isDirectory()) return null;
  for (let depth = 0; depth < 64; depth++) {
    if (await knownRoot(dir, { home })) return dir;
    try {
      await fs.lstat(path.join(dir, '.git'));
      return null;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function identifier(value) {
  return typeof value === 'string' && ID.test(value);
}

// Codex reports per-attempt counts. The request id spans retries. A turn
// alone is not unique, and the same completed attempt can be delivered twice.
function codexUsage(packet) {
  const { request_id: request, attempt_number: attempt, token_usage: usage, session_id: session } = packet;
  if (!identifier(request) || !Number.isSafeInteger(attempt) || attempt < 1 ||
      !['completed', 'failed', 'cancelled'].includes(packet.status) ||
      !usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const counters = {};
  for (const [field, key] of Object.entries(COUNTERS)) {
    if (usage[field] == null) continue;
    if (!validReportedTokens(usage[field])) return null;
    counters[key] = usage[field];
  }
  if (!Object.keys(counters).length) return null;
  return {
    eventType: 'observer_usage_reported',
    sourceRecordId: ['codex', session, request, attempt].join(':'),
    model: packet.model,
    payload: {
      adapter: 'codex-hook', counter: 'delta', ...counters,
      sessionHash: createHash('sha256').update(session).digest('hex'),
    },
  };
}

function observation(source, packet) {
  const { hook_event_name: name, session_id: session } = packet;
  if (!identifier(session)) return null;
  if (source === 'codex' && name === 'PostModelRequest') return codexUsage(packet);
  const starts = name === 'SessionStart' && START[source].includes(packet.source);
  const ends = name === 'SessionEnd' && END[source].includes(packet.reason);
  if (!starts && !ends) return null;
  // Retain original Codex identity across upgrades. Reopening the same
  // session is not an additional session, nor is context compaction.
  return {
    eventType: starts ? 'observer_session_started' : 'observer_session_ended',
    sourceRecordId: source === 'codex' ? session : source + ':' + session,
    model: starts ? packet.model : null,
    payload: { adapter: source + '-hook' },
  };
}

// A managed child inherits AGENTBOARD_ROOT. Never count that launch twice.
// Hook output may be used for provider control. Emit nothing on either stream,
// including on malformed input, inaccessible profiles and unavailable storage.
async function observe(source, project, { home, alias, input }) {
  if (process.env.AGENTBOARD_ROOT) return;
  try {
    const packet = await readHook(input);
    if (!packet || typeof packet.cwd !== 'string' || packet.cwd.length > 4096 ||
        !path.isAbsolute(packet.cwd) || projectKey(packet.cwd) !== projectKey(project) ||
        (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(packet.cwd))) return;
    const event = observation(source, packet);
    if (!event) return;
    const root = await findRoot(project, home);
    if (!root || !await allowed(root, source, { home })) return;
    const enrollment = await getEnrollment(root, { home });
    if (!enrollment) return;
    if (alias !== undefined) await verifyInsightsAlias(enrollment, alias, { home });
    await ingestInsights(enrollment.projectId, [{
      ...event, source: 'observer', occurredAt: new Date().toISOString(),
    }], { home });
  } catch { /* An optional observer must never interfere with a session. */ }
}

module.exports = {
  observeCodexHook: (project, options) => observe('codex', project, options),
  observeClaudeHook: (project, options) => observe('claude', project, options),
  observeKimiHook: (project, options) => observe('kimi', project, options),
};
