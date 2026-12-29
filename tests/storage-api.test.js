'use strict';

require('./helpers/env.js');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { startBoard } = require('./helpers/board.js');
const { fetch } = require('./helpers/bounded.js');
const { readJson } = require('./helpers/response.js');
const { tempDir } = require('./helpers/tmp.js');
const { waitFor } = require('./helpers/wait.js');

async function setup(t, makeEnv = () => ({})) {
  const root = await fs.realpath(tempDir('briefboard-storage-api-'));
  await fs.mkdir(path.join(root, 'doc', 'brief'), { recursive: true });
  await fs.writeFile(path.join(root, 'doc', 'backlog.md'), '# Backlog\n');
  const server = await startBoard(root, await makeEnv(root));
  t.after(() => server.stop());
  return { root, server };
}

function get(server, route = '/api/storage', headers = {}) {
  return fetch(server.baseUrl + route, { headers });
}

function post(server, action, body = '{}', headers = {}) {
  return fetch(server.baseUrl + `/api/storage/${action}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body });
}

function nativeStatus(server, route, method, headers) {
  return new Promise((resolve, reject) => {
    const request = http.request(server.baseUrl + route, { method, headers, timeout: 5000 }, response => {
      response.resume();
      response.once('error', reject);
      response.once('end', () => resolve(response.statusCode));
    });
    request.once('error', reject);
    request.once('timeout', () => request.destroy(Error('The synthetic HTTP request timed out')));
    request.end();
  });
}

async function awaitMeasurement(server) {
  return waitFor(async () => {
    const response = await get(server);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const result = await readJson(response);
    return result.latest && !result.active && result;
  }, undefined, 'the local storage cache to be ready');
}

const stockLocal = process.platform === 'linux' || (process.platform === 'win32' && /^C:\\Windows$/i.test(process.env.SystemRoot || ''));

it('serves cached capacity without roots, preserves normal board work, and offers no cleanup', async (t) => {
  const { root, server } = await setup(t);
  const [initial, board] = await Promise.all([get(server), get(server, '/api/board')]);
  assert.equal(initial.status, 200);
  assert.equal(board.status, 200);
  const start = await readJson(initial);
  assert.equal(start.configured, 0);
  assert.deepEqual(start.cleanup, { available: false });
  const result = await awaitMeasurement(server);
  assert.equal(result.latest.inventory, null);
  if (stockLocal) {
    assert.match(result.volume.capacityBytes, /^\d+$/);
    assert.match(result.volume.availableBytes, /^\d+$/);
    assert.ok(BigInt(result.volume.capacityBytes) >= BigInt(result.volume.availableBytes));
  } else assert.equal(result.volume, null);
  assert.ok(!JSON.stringify(result).includes(root));
  assert.equal((await post(server, 'refresh')).status, 202);
  const cancel = await post(server, 'cancel');
  assert.ok([200, 202].includes(cancel.status));
  await readJson(cancel);
});

it('primes only capacity from direct local Attention and leaves ordinary board data untouched', async (t) => {
  const { root, server } = await setup(t, () => ({ BRIEFBOARD_STORAGE_ALERTS: '{"warningGiB":1000000,"criticalGiB":1}' }));
  const initial = await readJson(await get(server, '/api/board'));
  assert.doesNotMatch(JSON.stringify(initial), /volume-pressure|storage-history/);
  let condition;
  if (stockLocal) condition = await waitFor(async () => {
    const response = await get(server, '/api/storage/alerts');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await readJson(response);
    assert.deepEqual(Object.keys(data), ['alerts']);
    return data.alerts.find(item => item.id === 'volume-pressure');
  }, undefined, 'the capacity-only Attention alert');
  else {
    const data = await readJson(await get(server, '/api/storage/alerts'));
    assert.deepEqual(data, { alerts: [] });
  }
  if (condition) {
    assert.equal(condition.suppressed, false);
    assert.equal(condition.key, undefined);
    assert.ok(!JSON.stringify(condition).includes(root));
  }
  const result = await awaitMeasurement(server);
  assert.equal(result.configured, 0);
  assert.equal(result.latest.inventory, null);
  assert.deepEqual(result.history.thresholds, { warningGiB: 1000000, criticalGiB: 1, growthGiB: 5 });
  assert.ok(result.history.windows.every(window => window.state === 'incomplete'));
});

it('inventories only the fixed configured folder and keeps paths and files out of other board routes',
  { skip: !stockLocal && 'requires an admitted local Windows or Linux fixture filesystem' }, async (t) => {
    const { root, server } = await setup(t, async (base) => {
      const folder = path.join(base, 'inventory-only');
      await fs.mkdir(folder);
      await fs.writeFile(path.join(folder, 'invoice.dat'), '123456789');
      await fs.writeFile(path.join(base, 'unconfigured.txt'), 'outside inventory');
      return { BRIEFBOARD_STORAGE_ROOTS: JSON.stringify([{ label: 'Fixture', path: folder }]) };
    });
    const data = await awaitMeasurement(server);
    const { warnings, reason, driveProof } = data.latest;
    assert.equal(data.latest.inventory?.logicalBytes, '9', JSON.stringify({
      volumeWarning: data.volumeWarning, warnings, reason, driveProof,
    }));
    assert.equal(data.latest.projects[0].label, 'Fixture');
    assert.equal(data.latest.inventory.largest[0].name, 'invoice.dat');
    assert.ok(!JSON.stringify(data).includes(root));
    assert.doesNotMatch(JSON.stringify(data), /unconfigured/);
    const normal = await readJson(await get(server, '/api/board'));
    assert.doesNotMatch(JSON.stringify(normal), /invoice\.dat/);
  });

it('rejects cross-origin, proxy, alternate host, path and payload input before touching inventory', async (t) => {
  const { server } = await setup(t, () => ({ BRIEFBOARD_ALLOWED_HOSTS: 'storage-proxy.invalid' }));
  for (const headers of [{ Host: 'storage-proxy.invalid' }, { Forwarded: 'for=127.0.0.1' }, { 'X-Forwarded-For': '127.0.0.1' },
    { Origin: 'http://foreign.invalid' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    const name = Object.keys(headers)[0];
    assert.equal(await nativeStatus(server, '/api/storage', 'GET', headers), 403, name);
    assert.equal(await nativeStatus(server, '/api/storage/alerts', 'GET', headers), 403, name);
    assert.equal(await nativeStatus(server, '/api/storage/refresh', 'POST', headers), 403, name);
  }
  assert.equal((await get(server, '/api/storage?path=C:/private')).status, 400);
  assert.equal((await get(server, '/api/storage/alerts?scope=private')).status, 400);
  assert.equal((await post(server, 'alerts')).status, 405);
  assert.equal((await post(server, 'refresh', '{"path":"../unauthorized"}')).status, 400);
  assert.equal((await post(server, 'refresh', 'null')).status, 400);
  assert.equal((await post(server, 'refresh', '{}', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await get(server, '/api/storage/refresh')).status, 405);
  assert.equal((await get(server, '/api/storage/delete')).status, 404);
});

it('does not serve storage on a public bind even through the local socket', async (t) => {
  const { server } = await setup(t, () => ({ AGENTBOARD_HOST: '0.0.0.0' }));
  assert.equal((await get(server)).status, 403);
  assert.equal((await get(server, '/api/storage/alerts')).status, 403);
  assert.equal((await get(server, '/api/storage/settings')).status, 403);
  assert.equal((await post(server, 'override', '{"id":"untrusted"}')).status, 403);
  assert.equal((await post(server, 'refresh')).status, 403);
  assert.equal((await get(server, '/api/board')).status, 200);
});

it('serves a guarded scope preview without saving or accepting filesystem selectors', async t => {
  const { root, server } = await setup(t);
  const local = await get(server, '/api/storage/settings');
  assert.equal(local.status, 200);
  assert.equal(local.headers.get('cache-control'), 'no-store');
  const before = await readJson(local);
  assert.equal(before.globals.criticalGiB, 20);
  assert.equal(before.globals.cleanupAutomatic, false);
  assert.equal(before.projects.length, 1);
  assert.ok(!JSON.stringify(before).includes(root));
  for (const headers of [{ Host: 'example.invalid' }, { 'X-Forwarded-For': '127.0.0.1' }, { Origin: 'http://other.invalid' }]) {
    assert.equal(await nativeStatus(server, '/api/storage/settings', 'GET', headers), 403);
    assert.equal(await nativeStatus(server, '/api/storage/settings/save', 'POST', headers), 403);
  }
  assert.equal((await get(server, '/api/storage/settings?path=..')).status, 400);
  assert.equal((await post(server, 'settings')).status, 405);
  const request = { scope: 'global', revision: before.revision, values: { directories: 1200, largest: 10 } };
  const preview = await post(server, 'settings/preview', JSON.stringify(request));
  assert.equal(preview.status, 200);
  assert.equal((await readJson(preview)).globals.directories, 1200);
  assert.equal((await readJson(await get(server, '/api/storage/settings'))).globals.directories, 1000);
  for (const bad of [{ ...request, path: root }, { ...request, scope: root }, { ...request, values: { directories: 100000 } }]) {
    const rejected = await post(server, 'settings/save', JSON.stringify(bad));
    assert.equal(rejected.status, 400);
    assert.equal((await readJson(rejected)).reason, 'storage-policy-invalid');
  }
  assert.equal((await post(server, 'override', '{"id":"00000000-0000-0000-0000-000000000000"}')).status, 409);
});
