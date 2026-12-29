'use strict';

const { createHash } = require('node:crypto');
const {
  getEnrollment, enrollInsights, disableInsights, withEnrollmentLock,
} = require('./insights');

const OFF = Object.freeze({ managed: false, codex: false, claude: false, kimi: false });

async function knownRoot(project, { home } = {}) {
  return Boolean(await getEnrollment(project, { home, includeDisabled: true }));
}

async function consentView(project, { home } = {}) {
  const saved = await getEnrollment(project, { home, includeDisabled: true, details: true });
  const enrolled = Boolean(saved && !saved.disabled);
  const sources = enrolled ? saved.sources : { ...OFF };
  const revision = createHash('sha256').update(JSON.stringify(saved)).digest('hex');
  return { enrolled, sources, revision };
}

async function consentStatus(project, options) {
  return (await consentView(project, options)).sources;
}

async function allowed(project, source, options) {
  if (!Object.hasOwn(OFF, source)) return false;
  try {
    return (await consentStatus(project, options))[source];
  } catch {
    return false;
  }
}

async function update(project, home, decide) {
  return withEnrollmentLock(project, home, async () => {
    const current = await consentView(project, { home });
    const sources = decide(current);
    if (Object.values(sources).some(Boolean)) {
      await enrollInsights(project, { home, sources, locked: true });
    } else if (current.enrolled) {
      await disableInsights(project, { home, locked: true });
    }
    return consentView(project, { home });
  });
}

async function setSource(project, source, enabled, { home } = {}) {
  if (!Object.hasOwn(OFF, source) || typeof enabled !== 'boolean') throw new Error('Invalid source');
  return update(project, home, current => ({ ...current.sources, [source]: enabled }));
}

async function saveConsent(project, body, { home } = {}) {
  const { sources, revision } = body || {};
  if (typeof revision !== 'string' || Object.keys(body).length !== 2 ||
      !sources || Object.keys(sources).length !== Object.keys(OFF).length ||
      !Object.keys(OFF).every(key => Object.hasOwn(sources, key) && typeof sources[key] === 'boolean')) {
    throw new Error('Invalid controls');
  }
  return update(project, home, current => {
    if (current.revision !== revision) throw new Error('Refresh the board and review these settings again');
    return sources;
  });
}

module.exports = { allowed, knownRoot, consentView, consentStatus, saveConsent, setSource };
