'use strict';

const path = require('node:path');
const { addAbortSignal } = require('node:stream');
const { getEnrollment, ingestInsights, verifyInsightsAlias } = require('./insights');

const MAX_HOOK_BYTES = 64 * 1024;
const STDIN_BUDGET_MS = 1500;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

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

function eventTypeFor({ hook_event_name: name, source, reason }) {
  if (name === 'SessionStart' && source === 'startup') return 'observer_session_started';
  if (name === 'SessionEnd' && reason === 'other') return 'observer_session_ended';
  return null;
}

// Command hooks use stdout for provider control messages. This bridge emits
// none. All missing or incompatible observation paths leave the session alone.
async function observeCodexHook(project, { home, alias, input }) {
  if (process.env.AGENTBOARD_ROOT) return;
  try {
    const packet = await readHook(input);
    if (!packet || typeof packet !== 'object') return;
    const eventType = eventTypeFor(packet);
    if (!eventType || typeof packet.session_id !== 'string' || !SESSION_ID.test(packet.session_id) ||
        typeof packet.cwd !== 'string' || packet.cwd.length > 4096 || !path.isAbsolute(packet.cwd) ||
        projectKey(packet.cwd) !== projectKey(project)) return;
    const enrollment = await getEnrollment(project, { home });
    if (!enrollment) return;
    if (alias !== undefined) await verifyInsightsAlias(enrollment, alias, { home });
    await ingestInsights(enrollment.projectId, [{
      eventType, source: 'observer', sourceRecordId: packet.session_id, occurredAt: new Date().toISOString(),
      model: packet.model,
      payload: { adapter: 'codex-hook' },
    }], { home });
  } catch {
    process.stderr.write('Insights Codex hook observation unavailable\n');
  }
}

module.exports = { observeCodexHook };
