'use strict';

require('./helpers/env.js');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createStorageHistory, LIMITS } = require('../server/storage-history');
const { tempDir } = require('./helpers/tmp.js');
const { waitFor } = require('./helpers/wait.js');

const anchor = Date.parse('2026-10-24T10:00:00.000Z');
const DAY = 86400000;
const GIB = 1024n ** 3n;
const project = 'a'.repeat(64);
const second = 'b'.repeat(64);
const scope = 'c'.repeat(64);
const otherScope = 'd'.repeat(64);
const drive = 'e'.repeat(64);
const otherDrive = 'f'.repeat(64);
const time = offset => new Date(anchor + offset).toISOString();

function observation(offset, { logical = 1n, more = null, free = 80n * GIB, inventoryKey = scope, volumeKey = drive, complete = true } = {}) {
  const at = time(offset);
  const projectRow = (key, label, bytes, category) => ({
    key, label, logicalBytes: String(bytes), categories: {
      repository: '0', dependencies: '0', build: '0', unclassified: '0', [category]: String(bytes),
    },
  });
  const projects = [projectRow(project, 'First < project', logical, 'build')];
  if (more !== null) projects.push(projectRow(second, 'Second project', more, 'unclassified'));
  return { at, complete, inventory: { scope: inventoryKey, logicalBytes: String(logical + (more || 0n)), projects },
    volume: free === null ? null : { observedAt: at, key: volumeKey, capacityBytes: String(200n * GIB), availableBytes: String(free) } };
}

async function fixture(t, attrs = {}) {
  const home = await fs.realpath(tempDir('briefboard-storage-history-'));
  const boardProject = path.join(home, 'board');
  const key = createHash('sha256').update(process.platform === 'win32' ? boardProject.toLowerCase() : boardProject).digest('hex');
  const file = path.join(home, 'storage-history', key + '.json');
  let now = anchor;
  const clock = () => now;
  function create(overrides = {}) {
    const service = createStorageHistory({ home, boardProject, clock, ...attrs, ...overrides });
    t.after(() => service.stop());
    return service;
  }
  const service = create();
  function observe(value, target = service) {
    now = Date.parse(value.at);
    target.observe(value);
  }
  async function save(value, target = service) {
    observe(value, target);
    return waitFor(() => {
      const state = target.snapshot();
      return state.status === 'available' && state.storedAt === value.at && state;
    }, undefined, 'the exact storage history sample to be sealed');
  }
  return { home, file, service, create, observe, save, setTime: offset => { now = anchor + offset; } };
}

it('reports exact deltas, measured timestamps and growing project/category rankings across four horizons', async t => {
  const { save, service, file } = await fixture(t);
  const base = 9007199254740995n;
  for (const [days, extra] of [[-31, 0n], [-8, 10n], [-1, 20n], [-0.5, 30n], [0, 40n]]) {
    await save(observation(days * DAY, { logical: base + extra, more: 91n - extra, free: 90n * GIB + extra }));
  }
  const history = service.snapshot();
  assert.deepEqual(history.windows.map(row => [row.window, row.state, row.from, row.to, row.changeBytes]), [
    ['previous', 'comparable', time(-DAY / 2), time(0), '0'], ['day', 'comparable', time(-DAY), time(0), '0'],
    ['week', 'comparable', time(-8 * DAY), time(0), '0'], ['month', 'comparable', time(-31 * DAY), time(0), '0'],
  ]);
  assert.deepEqual(history.windows[1].projects, [{ label: 'First < project', changeBytes: '20' }, { label: 'Second project', changeBytes: '-20' }]);
  assert.deepEqual(history.windows[1].categories.map(row => [row.label, row.changeBytes]), [
    ['build', '20'], ['dependencies', '0'], ['repository', '0'], ['unclassified', '-20'],
  ]);
  assert.equal(history.volume.changeBytes, '10');
  assert.equal(history.points.at(-1).logicalBytes, String(base + 91n));
  assert.doesNotMatch(JSON.stringify(history), new RegExp(scope + '|' + project + '|' + drive));
  assert.doesNotMatch(await fs.readFile(file, 'utf8'), /First|Second|project-1/);
});

it('distinguishes incompatible, insufficient and incomplete comparisons without silently skipping a different scope', async t => {
  const { save, service, observe } = await fixture(t);
  await save(observation(-2 * DAY));
  const middle = await save(observation(-DAY, { inventoryKey: otherScope, volumeKey: otherDrive }));
  assert.deepEqual(middle.windows.slice(0, 3).map(row => row.state), ['incompatible', 'incompatible', 'insufficient']);
  const latest = await save(observation(0));
  assert.deepEqual(latest.windows.map(row => row.state), ['incompatible', 'incompatible', 'insufficient', 'insufficient']);
  assert.equal(latest.volume.state, 'incompatible');
  observe(observation(LIMITS.cadenceMs - 1, { complete: false }));
  assert.ok(service.snapshot().windows.every(row => row.state === 'incomplete'));
  assert.equal(service.snapshot().points.length, 0);
});

it('deduplicates and elevates alerts, suppresses stale/unverified scope, and only clears using fresh compatible evidence', async t => {
  const { save, service, setTime, create } = await fixture(t);
  await save(observation(-DAY, { logical: 10n, free: 49n * GIB }));
  assert.deepEqual(service.alerts().map(alert => [alert.id, alert.severity]), [['volume-pressure', 'warning']]);
  await save(observation(0, { logical: 6n * GIB, free: 19n * GIB }));
  assert.deepEqual(service.alerts().map(alert => [alert.id, alert.severity]), [['volume-pressure', 'critical'], ['project-growth', 'warning']]);
  const cadence = LIMITS.cadenceMs;
  await save(observation(cadence, { complete: false, free: 60n * GIB, volumeKey: otherDrive }));
  assert.deepEqual(service.alerts().map(alert => [alert.id, alert.reason]), [['volume-pressure', 'incompatible'], ['project-growth', 'unverified']]);
  await save(observation(2 * cadence, { complete: false, free: 50n * GIB }));
  assert.deepEqual(service.alerts().map(alert => [alert.id, alert.reason]), [['project-growth', 'unverified']]);
  setTime(3 * cadence);
  assert.equal(service.alerts()[0].reason, 'stale');
  service.stop();

  const reopening = create();
  const reopened = await save(observation(3 * cadence, { complete: false, free: 51n * GIB }), reopening);
  assert.deepEqual(reopened.alerts.map(alert => [alert.id, alert.reason]), [['project-growth', 'stale']]);
  const recovered = await save(observation(DAY, { logical: 6n * GIB, free: 60n * GIB }), reopening);
  assert.deepEqual(recovered.alerts, []);
});

it('bounds retained UTC days, detailed rows, bytes and write cadence', async t => {
  const { save, file, observe, service } = await fixture(t);
  await fs.mkdir(path.dirname(file), { mode: 0o700 });
  const row = offset => {
    const input = observation(offset);
    return { at: input.at, inventory: { ...input.inventory, at: input.at }, volume: input.volume };
  };
  const seed = { schema: 1,
    detail: Array.from({ length: LIMITS.detailRows }, (_, index) => row((index - LIMITS.detailRows) * LIMITS.cadenceMs)),
    daily: Array.from({ length: LIMITS.dailyRows }, (_, index) => row((index - LIMITS.dailyRows) * DAY)),
  };
  await fs.writeFile(file, JSON.stringify(seed), { mode: 0o600 });
  await save(observation(0));
  const bytes = await fs.readFile(file);
  const store = JSON.parse(bytes);
  assert.ok(bytes.length <= LIMITS.bytes);
  assert.equal(store.detail.length, 672);
  assert.equal(store.daily.length, 90);
  assert.equal(store.daily[0].at, time(-89 * DAY));
  assert.equal(store.detail[0].at, time(-7 * DAY + LIMITS.cadenceMs));
  observe(observation(LIMITS.cadenceMs - 1, { logical: 1024n }));
  assert.equal(service.snapshot().storedAt, time(0));
  assert.deepEqual(await fs.readFile(file), bytes);
});

it('retains the sealed sample through failed replace, an occupied lock, abandoned staging, and corrupt storage', async t => {
  let refuse = false;
  const io = { ...fs, async rename(from, to) {
    if (refuse) throw Object.assign(Error('fixture rename refusal'), { code: 'EPERM' });
    return fs.rename(from, to);
  } };
  const { save, observe, create, service, file } = await fixture(t, { io });
  await save(observation(-DAY));
  const sealed = await fs.readFile(file);
  refuse = true;
  observe(observation(0));
  await waitFor(() => service.snapshot().status === 'unavailable', undefined, 'the failed history write');
  assert.deepEqual(await fs.readFile(file), sealed);
  assert.equal(service.snapshot().windows[1].state, 'comparable');
  await assert.rejects(fs.lstat(file + '.tmp'), { code: 'ENOENT' });
  service.stop();

  await fs.writeFile(file + '.lock', 'another actor', { mode: 0o600 });
  const reader = create();
  observe(observation(0), reader);
  await waitFor(() => reader.snapshot().status === 'busy', undefined, 'the cooperating history lock');
  assert.equal(reader.snapshot().windows[1].state, 'comparable');
  assert.equal(await fs.readFile(file + '.lock', 'utf8'), 'another actor');
  await fs.unlink(file + '.lock');

  await fs.writeFile(file + '.tmp', 'undetermined staging', { mode: 0o600 });
  const staged = create();
  observe(observation(0), staged);
  await waitFor(() => staged.snapshot().status === 'staged', undefined, 'the undetermined staging file');
  assert.deepEqual(await fs.readFile(file), sealed);
  assert.equal(await fs.readFile(file + '.tmp', 'utf8'), 'undetermined staging');

  await fs.writeFile(file, '{broken');
  const broken = create();
  observe(observation(0), broken);
  await waitFor(() => broken.snapshot().status === 'corrupt', undefined, 'the malformed history refusal');
  assert.equal(await fs.readFile(file, 'utf8'), '{broken');
});

it('refuses storage under a configured root and linked files, and admits only bounded sane threshold settings', async t => {
  const { service, observe, save, create, file, home } = await fixture(t, { config: '{"warningGiB":5,"criticalGiB":20}' });
  assert.equal(service.snapshot().configurationWarning, 'invalid-thresholds');
  assert.deepEqual(service.snapshot().thresholds, { warningGiB: 50, criticalGiB: 20, growthGiB: 5 });
  const overlap = create({ conflicts: () => true });
  observe(observation(0), overlap);
  await waitFor(() => overlap.snapshot().status === 'unavailable', undefined, 'the denied inventory/history overlap');
  await assert.rejects(fs.lstat(path.join(home, 'storage-history')), { code: 'ENOENT' });
  await save(observation(0));
  const alias = path.join(home, 'ordinary-fixture-link.json');
  await fs.link(file, alias);
  const linked = create({ config: '{"warningGiB":8,"criticalGiB":3,"growthGiB":2}' });
  observe(observation(DAY), linked);
  await waitFor(() => linked.snapshot().status === 'corrupt', undefined, 'the hardlink refusal');
  assert.equal(linked.snapshot().configurationWarning, null);
  assert.deepEqual(linked.snapshot().thresholds, { warningGiB: 8, criticalGiB: 3, growthGiB: 2 });
  assert.equal(await fs.readFile(file, 'utf8'), await fs.readFile(alias, 'utf8'));
});
