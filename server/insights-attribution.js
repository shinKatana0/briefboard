'use strict';

const ROLES = new Set(['briefing', 'worker', 'reviewer']);
const HARNESSES = new Set(['codex', 'claude-code', 'kimi-cli', 'custom']);
const PROVIDERS = new Set(['openai', 'anthropic', 'moonshot', 'openai-compatible', 'local', 'custom']);
const TASK_TYPES = new Set(['feature', 'bug', 'external']);
const MAX_TOKENS = 10_000_000_000;
const CREDENTIAL_PREFIX = /^(?:sk[-_]|pk[-_]|eyJ|gh[pousr]_|xox[baprs]-|bearer[-_]|api[-_]key)/i;

function modelIdentifier(value) {
  if (typeof value !== 'string' || value.length > 96 ||
      !/^[a-z0-9][a-z0-9._-]*(?:[/:][a-z0-9][a-z0-9._-]*)?$/i.test(value) ||
      value.split(/[/:]/).some(segment => CREDENTIAL_PREFIX.test(segment))) return null;
  return value;
}

function providerIdentifier(value) {
  if (PROVIDERS.has(value)) return value;
  return typeof value === 'string' && /^custom:[a-z][a-z0-9-]{0,31}$/.test(value) &&
    modelIdentifier(value.slice(7)) ? value : null;
}

function cleanManagedAttribution(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
  const declared = data.provenance === 'owner-declared';
  const harness = declared && HARNESSES.has(data.harness) ? data.harness : null;
  const provider = declared ? providerIdentifier(data.provider) : null;
  const model = declared ? modelIdentifier(data.model) : null;
  return {
    role: ROLES.has(data.role) ? data.role : null,
    taskType: TASK_TYPES.has(data.taskType) ? data.taskType : null,
    harness, provider, model,
    provenance: harness || provider || model ? 'owner-declared' : 'unknown',
  };
}

function configKey(role, profile) {
  return JSON.stringify([role, profile]);
}

function parseManagedAttribution(raw) {
  const declarations = new Map();
  if (typeof raw !== 'string' || raw.length > 32_768) return declarations;
  let rows;
  try { rows = JSON.parse(raw); } catch { return declarations; }
  if (!Array.isArray(rows) || rows.length > 128) return declarations;
  const seen = new Set();
  for (const row of rows) {
    if (!row || !ROLES.has(row.role) || typeof row.profile !== 'string' ||
        row.profile.length > 96 || /[\p{Cc}\p{Cf}]/u.test(row.profile) || row.profile.trim() !== row.profile) continue;
    const key = configKey(row.role, row.profile);
    if (seen.has(key)) {
      declarations.delete(key);
      continue;
    }
    seen.add(key);
    const { harness, provider, model, provenance } = cleanManagedAttribution({
      harness: row.harness, provider: row.provider, model: row.model, provenance: 'owner-declared',
    });
    declarations.set(key, { harness, provider, model, provenance, totalTokens: row.usage === 'declared-total-tokens' });
  }
  return declarations;
}

function managedLaunchAttribution(declarations, kind, profile, taskType) {
  const role = kind === 'orchestrator' ? 'reviewer' : kind;
  const declaration = declarations.get(configKey(role, profile));
  return {
    payload: cleanManagedAttribution({ ...declaration, role, taskType }),
    totalTokens: declaration?.totalTokens === true,
  };
}

function validReportedTokens(number) {
  return Number.isSafeInteger(number) && number >= 0 && number <= MAX_TOKENS;
}

module.exports = { cleanManagedAttribution, parseManagedAttribution, managedLaunchAttribution, validReportedTokens };
