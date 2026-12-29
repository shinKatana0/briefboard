'use strict';

require('./helpers/env.js');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tempDir } = require('./helpers/tmp.js');
const { waitFor } = require('./helpers/wait.js');
const { createStoragePolicy, createStorageAdmission, DEFAULTS, SCAN_MAX, scopeKey } = require('../server/storage-policy');

const GIB = 1024n ** 3n;
const supported = { skip: !['linux', 'win32'].includes(process.platform) };
const failure = policyCode => ({ policyCode });

async function fixture(options = {}) {
  const base = await fs.realpath(tempDir('briefboard-storage-policy-'));
  const project = path.join(base, 'board');
  const other = path.join(base, 'other');
  const home = path.join(base, 'home');
  await Promise.all([fs.mkdir(project), fs.mkdir(other), fs.mkdir(home, { mode: 0o700 })]);
  let nativeChecks = 0;
  const config = { home, boardProject: project, scopes: () => [{ root: other, label: 'Fixture' }],
    profiles: () => ['normal', 'heavy'], verifyScopes: async () => true,
    windowsAuthority: async () => { nativeChecks++; return true; }, ...options };
  return { project, other, home, policy: createStoragePolicy(config), config, checks: () => nativeChecks };
}

it('previews, saves and reopens exact defaults and scoped settings, with optimistic revision and reset', supported, async () => {
  const { policy, config, other, checks } = await fixture();
  await policy.reload();
  assert.equal(checks(), 0, 'No native checker on cold default');
  assert.deepEqual(policy.effective(), DEFAULTS);
  const request = { scope: 'global', revision: 'default', values: { criticalGiB: 3, warningGiB: 7, heavyProfiles: ['heavy'] } };
  const preview = await policy.change(request, true);
  assert.equal(preview.globals.warningGiB, 7);
  assert.equal(policy.effective().warningGiB, 50);
  assert.equal(policy.revision(), 'default');
  const saved = await policy.change(request);
  const key = scopeKey(other);
  assert.notEqual(saved.revision, 'default');
  await assert.rejects(policy.change(request), failure('storage-policy-stale'));
  const values = { segmentMiB: 4, runMiB: 8, entries: 22000, files: 12000, cleanupAutomatic: true };
  await policy.change({ scope: key, revision: saved.revision, values });
  const reader = createStoragePolicy(config);
  await reader.reload();
  assert.equal(reader.effective().cleanupAutomatic, false);
  assert.equal(reader.effective(key).criticalGiB, 3);
  assert.equal(reader.effective(key).segmentMiB, 4);
  assert.equal(reader.effective(key).cleanupAutomatic, true);
  const reset = await reader.change({ scope: key, revision: reader.revision(), values: null });
  assert.deepEqual(reset.projects.find(row => row.key === key).overrides, {});
  assert.equal(reader.effective(key).segmentMiB, 20);
});

it('refuses overflow, undeclared roots and profiles, inconsistent capture limits and unavailable authority', supported, async () => {
  const { policy, config, project, home } = await fixture();
  for (const values of [{ entries: SCAN_MAX.entries + 1 }, { files: Number.MAX_SAFE_INTEGER },
    { directories: '40' }, { timeMs: Infinity }, { largest: SCAN_MAX.largest + 1 }, { warningGiB: 2 },
    { segmentMiB: 2, runMiB: 20 }, { segmentMiB: 4, runMiB: 7 }, { heavyProfiles: ['not-declared'] },
    { paths: [project] }]) {
    await assert.rejects(policy.change({ scope: 'global', revision: 'default', values }, true), failure('storage-policy-invalid'));
  }
  await assert.rejects(policy.change({ scope: '0'.repeat(64), revision: 'default', values: {} }), failure('storage-policy-invalid'));
  await assert.rejects(createStoragePolicy({ ...config, home: project }).change({ scope: 'global', revision: 'default', values: {} }),
    failure('storage-policy-held'));
  const refused = createStoragePolicy({ ...config, verifyScopes: async () => false });
  await assert.rejects(refused.change({ scope: 'global', revision: 'default', values: {} }), failure('storage-policy-held'));
  await assert.rejects(fs.lstat(path.join(home, 'storage-policy')), { code: 'ENOENT' });
  if (process.platform === 'win32') {
    const noAuthority = createStoragePolicy({ ...config, windowsAuthority: async () => false });
    await assert.rejects(noAuthority.change({ scope: 'global', revision: 'default', values: {} }), failure('storage-policy-held'));
    await assert.rejects(fs.lstat(path.join(home, 'storage-policy')), { code: 'ENOENT' });
  }
});

it('retains the last verified settings on invalid linked content and distinguishes trust from a reported release hash', supported, async () => {
  const known = 'a'.repeat(64);
  const record = (version, verifiedAt, sha256) => ({ version, verifiedAt, sha256 });
  const releases = [{ platform: 'linux', arch: 'x64', channel: 'stable', slots: 1, releases: [
    record('1.0', '2026-01-01T04:00:00.000Z', known),
    record('2.0', '2026-02-01T04:00:00.000Z', known),
    record('3.0', '2026-03-01T04:00:00.000Z', known),
    record('4.0', '2026-04-01T04:00:00.000Z', 'b'.repeat(64)),
  ] }];
  const { policy, home, config } = await fixture();
  const saved = await policy.change({ scope: 'global', revision: 'default', values: { releases } });
  assert.deepEqual(saved.releasePlan.map(row => row.recommendation), Array(4).fill('needs-review'));
  const syntheticTrust = createStoragePolicy({ ...config, verifiedRelease: (target, item) =>
    target.platform === 'linux' && target.arch === 'x64' && target.channel === 'stable' && item.sha256 === known });
  await syntheticTrust.reload();
  assert.deepEqual(syntheticTrust.view().releasePlan.map(row => row.recommendation), ['verified-history', 'rollback', 'latest', 'needs-review']);
  const settings = path.join(home, 'storage-policy', 'settings.json');
  const original = await fs.readFile(settings);
  const linked = path.join(home, 'outside-link.json');
  await fs.link(settings, linked);
  await policy.reload();
  assert.equal(policy.warning(), 'storage-policy-corrupt');
  assert.equal(policy.revision(), saved.revision);
  await assert.rejects(policy.change({ scope: 'global', revision: saved.revision, values: {} }), failure('storage-policy-corrupt'));
  assert.deepEqual(await fs.readFile(linked), original);
});

it('avoids rechecking unchanged ordinary policy authority and retains verified heavy classification after file loss', supported, async () => {
  const { policy, home, checks } = await fixture();
  await policy.reload();
  assert.equal(checks(), 0);
  await policy.change({ scope: 'global', revision: 'default', values: { heavyProfiles: ['heavy'] } });
  await policy.reload();
  const admittedChecks = checks();
  let calls = 0;
  const admission = createStorageAdmission({ policy, observe: async () => { calls++; return null; } });
  const request = { taskId: 'T-0001', profile: 'normal', ownerLocal: true };
  assert.deepEqual(await admission.check(request), {});
  assert.equal(checks(), admittedChecks);
  assert.equal(calls, 0);
  const revision = policy.revision();
  await fs.unlink(path.join(home, 'storage-policy', 'settings.json'));
  assert.deepEqual(await admission.check(request), {});
  assert.equal(policy.revision(), revision);
  assert.deepEqual(policy.effective().heavyProfiles, ['heavy']);
  assert.equal((await admission.check({ ...request, profile: 'heavy' })).reason, 'storage-policy-unavailable');
  assert.equal(calls, 0);
  assert.equal(policy.view().warning, 'storage-policy-unavailable');
});

it('performs a fresh authority read after a concurrent weaker policy observation', supported, async () => {
  let blocked = false;
  let entered = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let authorityChecks = 0;
  const { policy } = await fixture({ windowsAuthority: async () => { authorityChecks++; return true; },
    io: { ...fs, async lstat(file, options) {
      if (blocked && file.endsWith('settings.json')) {
        blocked = false;
        entered = true;
        await gate;
      }
      return fs.lstat(file, options);
    }, async statfs(file, options) {
      authorityChecks++;
      return fs.statfs(file, options);
    } } });
  await policy.change({ scope: 'global', revision: 'default', values: { heavyProfiles: ['heavy'] } });
  await policy.reload();
  const before = authorityChecks;
  blocked = true;
  const light = policy.reload();
  let strong;
  try {
    await waitFor(() => entered, undefined, 'the exact cached leaf observation barrier');
    strong = policy.reload({ freshAuthority: true });
    assert.equal(authorityChecks, before);
  } finally {
    release();
  }
  assert.equal(await light, true);
  assert.equal(await strong, true);
  assert.equal(authorityChecks, before + 1, 'The bounded strong request cannot inherit the weak result');
});

it('checks only the explicit heavy class, binds a one-shot grant to refusal, revision and volume, and rechecks actual capacity', async () => {
  let revision = 'one';
  let now = 0;
  let calls = 0;
  let result = { key: 'work-volume', availableBytes: String(9n * GIB) };
  let settings = { ...DEFAULTS, criticalGiB: 10, heavyProfiles: ['heavy'] };
  let usage = null;
  const policy = { reload: async () => {}, effective: () => settings, revision: () => revision, warning: () => null };
  const admission = createStorageAdmission({ policy, clock: () => now, observe: async () => { calls++; return result; }, projectBudget: () => usage });
  const explicit = { taskId: 'T-0001', profile: 'heavy', ownerLocal: true };
  assert.deepEqual(await admission.check({ ...explicit, profile: '' }), {});
  assert.deepEqual(await admission.check({ ...explicit, profile: 'normal' }), {});
  assert.equal(calls, 0);
  assert.equal((await admission.check(explicit)).reason, 'storage-critical');
  const first = admission.view();
  assert.ok(first.overrideAvailable);
  assert.ok(admission.authorize(first.id));
  assert.equal((await admission.check({ ...explicit, ownerLocal: false })).reason, 'storage-critical');
  assert.equal((await admission.check({ ...explicit, taskId: 'T-0002', ownerLocal: false })).reason, 'storage-critical');
  result.availableBytes = String(8n * GIB);
  const losing = await admission.check(explicit);
  assert.ok(losing.valid(), 'Availability changes do not consume a matching grant');
  const winning = await admission.check(explicit);
  winning.claim();
  assert.equal(losing.valid(), false);
  assert.equal((await admission.check(explicit)).reason, 'storage-critical');
  assert.ok(admission.authorize(admission.view().id));
  result.availableBytes = null;
  assert.equal((await admission.check(explicit)).reason, 'storage-capacity-unverified');
  assert.equal(admission.view().overrideReady, false);
  assert.ok(admission.authorize(admission.view().id));
  result = { key: 'different-mount', availableBytes: null };
  assert.equal((await admission.check(explicit)).reason, 'storage-capacity-unverified');
  assert.equal(admission.view().overrideReady, false);
  assert.ok(admission.authorize(admission.view().id));
  revision = 'two';
  assert.equal((await admission.check(explicit)).reason, 'storage-capacity-unverified');
  assert.ok(admission.authorize(admission.view().id));
  now += 120001;
  assert.equal((await admission.check(explicit)).reason, 'storage-capacity-unverified');
  assert.equal(admission.view().overrideReady, false);
  result = null;
  assert.equal((await admission.check(explicit)).reason, 'storage-capacity-unverified');
  assert.equal(admission.authorize(admission.view().id), false);
  result = { key: 'work-volume', availableBytes: String(12n * GIB) };
  settings = { ...settings, temporaryGiB: 3 };
  assert.equal((await admission.check(explicit)).reason, 'storage-planned-budget');
  settings = { ...settings, temporaryGiB: 0, projectGiB: 5 };
  assert.deepEqual(await admission.check(explicit), {}, 'Unknown project usage is not an exact budget failure');
  usage = String(5n * GIB);
  assert.equal((await admission.check(explicit)).reason, 'storage-project-budget');
});
