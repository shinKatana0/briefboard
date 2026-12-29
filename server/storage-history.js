'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const DAY = 86400000;
const SCHEMA = 1;
const LIMITS = Object.freeze({ cadenceMs: 900000, detailDays: 7, dailyDays: 90, detailRows: 672, dailyRows: 90, bytes: 2 * 1024 * 1024 });
const GIB = 1024n ** 3n;
const CATEGORIES = ['repository', 'dependencies', 'build', 'unclassified'];
const WINDOWS = [['previous', 0, Infinity], ['day', DAY, DAY / 4], ['week', 7 * DAY, DAY], ['month', 30 * DAY, DAY]];
const KEY = /^[a-f0-9]{64}$/;
const DECIMAL = /^(?:0|[1-9][0-9]{0,31})$/;

const time = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d\d\dZ$/.test(value) ? Date.parse(value) : NaN;
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const hasTime = value => Number.isFinite(time(value));
const isKey = value => typeof value === 'string' && KEY.test(value);
const isBytes = value => typeof value === 'string' && DECIMAL.test(value);
const delta = (a, b) => String(BigInt(a) - BigInt(b));
const empty = () => ({ schema: SCHEMA, detail: [], daily: [] });

function thresholds(raw) {
  const defaults = { warningGiB: 50, criticalGiB: 20, growthGiB: 5 };
  let selected = defaults;
  let warning = null;
  if (raw) {
    try {
      if (typeof raw !== 'string' || raw.length > 1024) throw new Error();
      const values = JSON.parse(raw);
      if (!values || Array.isArray(values) || typeof values !== 'object' || Object.keys(values).some(key => !Object.hasOwn(defaults, key))) throw new Error();
      selected = { ...defaults, ...values };
      if (Object.values(selected).some(value => !Number.isInteger(value) || value <= 0 || value > 1000000) ||
          selected.criticalGiB > selected.warningGiB) throw new Error();
    } catch {
      selected = defaults;
      warning = 'invalid-thresholds';
    }
  }
  return { warning, ...selected, warningBytes: BigInt(selected.warningGiB) * GIB,
    criticalBytes: BigInt(selected.criticalGiB) * GIB, growthBytes: BigInt(selected.growthGiB) * GIB };
}

function validInventory(item) {
  return item && hasTime(item.at) && isKey(item.scope) && isBytes(item.logicalBytes) &&
    Array.isArray(item.projects) && item.projects.length <= 12 && item.projects.length > 0 &&
    new Set(item.projects.map(project => project?.key)).size === item.projects.length && item.projects.every(project =>
      project && isKey(project.key) && isBytes(project.logicalBytes) && project.categories &&
      Object.keys(project.categories).length === CATEGORIES.length && CATEGORIES.every(key => isBytes(project.categories[key])) &&
      CATEGORIES.reduce((sum, key) => sum + BigInt(project.categories[key]), 0n) === BigInt(project.logicalBytes)) &&
    item.projects.reduce((sum, project) => sum + BigInt(project.logicalBytes), 0n) === BigInt(item.logicalBytes);
}

function validVolume(item) {
  return item && hasTime(item.observedAt) && isKey(item.key) && isBytes(item.capacityBytes) && isBytes(item.availableBytes) &&
    BigInt(item.capacityBytes) > 0n && BigInt(item.availableBytes) <= BigInt(item.capacityBytes);
}

function rowFrom(input) {
  if (!hasTime(input.at)) return null;
  const item = input.complete && input.inventory ? { ...input.inventory, at: input.at } : null;
  const inventory = validInventory(item) ? { at: item.at, scope: item.scope, logicalBytes: item.logicalBytes,
    projects: item.projects.map(({ key, logicalBytes, categories }) => ({ key, logicalBytes, categories })) } : null;
  const volume = validVolume(input.volume) && time(input.volume.observedAt) <= time(input.at) ? input.volume : null;
  return inventory || volume ? { at: input.at, inventory, volume } : null;
}

function validRows(rows, cap) {
  return Array.isArray(rows) && rows.length <= cap && rows.every((row, i) => row && hasTime(row.at) &&
    (i === 0 || row.at > rows[i - 1].at) && (row.inventory || row.volume) &&
    (row.inventory === null || (validInventory(row.inventory) && time(row.inventory.at) <= time(row.at))) &&
    (row.volume === null || (validVolume(row.volume) && time(row.volume.observedAt) <= time(row.at))));
}

function trim(data, now, limits) {
  return { schema: SCHEMA, detail: data.detail.filter(row => time(row.at) > now - limits.detailDays * DAY).slice(-limits.detailRows),
    daily: data.daily.filter(row => time(row.at) > now - limits.dailyDays * DAY).slice(-limits.dailyRows) };
}

function add(data, row, limits) {
  const current = trim(data, time(row.at), limits);
  const last = current.detail.at(-1);
  const dailyLast = current.daily.at(-1);
  const lastAt = Math.max(last ? time(last.at) : -Infinity, dailyLast ? time(dailyLast.at) : -Infinity);
  if (time(row.at) - lastAt < limits.cadenceMs) return null;
  current.detail.push(row);
  if (dailyLast?.at.slice(0, 10) === row.at.slice(0, 10)) {
    current.daily[current.daily.length - 1] = { at: row.at, inventory: row.inventory || dailyLast.inventory, volume: row.volume || dailyLast.volume };
  } else current.daily.push(row);
  const next = trim(current, time(row.at), limits);
  let text = JSON.stringify(next) + '\n';
  while (Buffer.byteLength(text) > limits.bytes) {
    // Keep the latest sample and prefer the older daily observations over dense recent rows.
    if (next.detail.length > 1) next.detail.splice(0, Math.min(32, next.detail.length - 1));
    else if (next.daily.length > 1) next.daily.splice(0, Math.min(8, next.daily.length - 1));
    else throw new StoreIssue('unavailable');
    text = JSON.stringify(next) + '\n';
  }
  return { next, text };
}

function samples(data, axis) {
  const stamp = axis === 'inventory' ? 'at' : 'observedAt';
  const series = new Map();
  for (const row of [...data.daily, ...data.detail]) if (row[axis]) series.set(row[axis][stamp], row[axis]);
  return [...series.values()].sort((a, b) => compareText(a[stamp], b[stamp]));
}

function previous(rows, current, span, slack, stamp, key) {
  const target = time(current[stamp]) - span;
  const nearest = rows.findLast(row => row[stamp] < current[stamp] && time(row[stamp]) <= target && time(row[stamp]) >= target - slack);
  if (!nearest) return { match: null, state: 'insufficient' };
  return nearest[key] === current[key] ? { match: nearest, state: 'comparable' } : { match: null, state: 'incompatible' };
}

function growthOrder(a, b) {
  const x = BigInt(a.changeBytes);
  const y = BigInt(b.changeBytes);
  return x === y ? compareText(a.label, b.label) : x > y ? -1 : 1;
}

function growth(current, baseline, labels) {
  const prior = new Map(baseline.projects.map(project => [project.key, project]));
  if (prior.size !== current.projects.length || !current.projects.every(project => prior.has(project.key))) return null;
  const projects = current.projects.map(project => ({ label: labels.get(project.key) || null, changeBytes: delta(project.logicalBytes, prior.get(project.key).logicalBytes) }));
  const categories = CATEGORIES.map(category => {
    const sum = rows => rows.projects.reduce((total, row) => total + BigInt(row.categories[category]), 0n);
    return { label: category, changeBytes: String(sum(current) - sum(baseline)) };
  });
  return { changeBytes: delta(current.logicalBytes, baseline.logicalBytes), projects: projects.sort(growthOrder), categories: categories.sort(growthOrder) };
}

function comparisons(data, current, labels) {
  const inventory = samples(data, 'inventory');
  const volume = samples(data, 'volume');
  const windows = WINDOWS.map(([window, span, slack]) => {
    if (!current?.inventory) return { window, state: 'incomplete' };
    const { match, state } = previous(inventory, current.inventory, span, slack, 'at', 'scope');
    const change = match ? growth(current.inventory, match, labels) : null;
    if (!change) return { window, state: match ? 'incompatible' : state };
    return { window, state, from: match.at, to: current.inventory.at, ...change };
  });
  const selected = current?.inventory ? [...inventory.filter(item => item.scope === current.inventory.scope && item.at < current.inventory.at), current.inventory] : [];
  const points = selected.slice(-12).map(item => ({ at: item.at, logicalBytes: item.logicalBytes }));
  const free = current?.volume;
  const reference = free ? previous(volume, free, 0, Infinity, 'observedAt', 'key') : null;
  return { windows, points, volume: !free ? { state: 'incomplete' } : reference.match ?
    { state: reference.state, from: reference.match.observedAt, to: free.observedAt, changeBytes: delta(free.availableBytes, reference.match.availableBytes) } :
    { state: reference.state } };
}

class StoreIssue extends Error {
  constructor(state) { super(state); this.state = state; }
}

function fileIdentity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function same(pathA, pathB) {
  return process.platform === 'win32' ? pathA.toLowerCase() === pathB.toLowerCase() : pathA === pathB;
}

async function ordinaryDirectory(io, directory) {
  const stat = await io.lstat(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino <= 0n || !same(directory, await io.realpath(directory))) throw new StoreIssue('unavailable');
  return stat;
}

async function ownedDirectory(io, home, conflicts) {
  const directory = path.join(home, 'storage-history');
  if (conflicts(directory)) throw new StoreIssue('unavailable');
  const parents = [];
  for (let parent = home; parent !== path.dirname(parent); parent = path.dirname(parent)) parents.push(parent);
  for (const parent of parents.reverse()) await ordinaryDirectory(io, parent);
  try { await io.mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await ordinaryDirectory(io, directory);
  if (process.platform !== 'win32' && (stat.mode & 0o077n || stat.uid !== BigInt(process.getuid()))) throw new StoreIssue('unavailable');
  return { directory, identity: fileIdentity(stat) };
}

async function readOwned(io, file, limits) {
  let stat;
  try { stat = await io.lstat(file, { bigint: true }); } catch (error) { if (error.code === 'ENOENT') return empty(); throw error; }
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limits.bytes)) throw new StoreIssue('corrupt');
  if (process.platform !== 'win32' && (stat.mode & 0o077n || stat.uid !== BigInt(process.getuid()))) throw new StoreIssue('unavailable');
  const handle = await io.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stable = next => next.isFile() && next.nlink === 1n && fileIdentity(next) === fileIdentity(stat) && next.size === stat.size && next.mtimeNs === stat.mtimeNs;
    if (!stable(await handle.stat({ bigint: true }))) throw new StoreIssue('unavailable');
    const buffer = Buffer.alloc(Number(stat.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== Number(stat.size) || !stable(await handle.stat({ bigint: true })) || !stable(await io.lstat(file, { bigint: true }))) {
      throw new StoreIssue('unavailable');
    }
    let data;
    try { data = JSON.parse(buffer.subarray(0, used).toString('utf8')); } catch { throw new StoreIssue('corrupt'); }
    if (data?.schema !== SCHEMA) throw new StoreIssue('incompatible');
    if (!validRows(data.detail, limits.detailRows) || !validRows(data.daily, limits.dailyRows)) throw new StoreIssue('corrupt');
    return data;
  } finally { await handle.close(); }
}

async function releaseFile(io, file, identity) {
  try {
    const stat = await io.lstat(file, { bigint: true });
    if (stat.isFile() && stat.nlink === 1n && fileIdentity(stat) === identity) await io.unlink(file);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function atomicOwnedWrite(io, file, text, guard) {
  const temporary = `${file}.tmp`;
  const handle = await io.open(temporary, 'wx', 0o600);
  let identity;
  try {
    try {
      identity = fileIdentity(await handle.stat({ bigint: true }));
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    await guard();
    const stat = await io.lstat(temporary, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || fileIdentity(stat) !== identity) throw new StoreIssue('unavailable');
    await io.rename(temporary, file);
  } finally { if (identity) await releaseFile(io, temporary, identity); }
}

function createStorageHistory({ home, boardProject, config, conflicts = () => false, io = fs, clock = Date.now,
  limits = LIMITS, staleMs = 1800000 }) {
  let settings = thresholds(config);
  const keyPath = process.platform === 'win32' ? boardProject.toLowerCase() : boardProject;
  const boardKey = createHash('sha256').update(keyPath).digest('hex');
  let data = empty();
  let status = 'waiting';
  let pending = null;
  let working = false;
  let closed = false;
  let latest = null;
  let observedAt = null;
  let discussion = comparisons(data, null, new Map());
  let labels = new Map();
  let pressure = null;
  let growthAlert = null;
  let lastAttempt = -Infinity;

  function grade(available) {
    return BigInt(available) < settings.criticalBytes ? 'critical' : BigInt(available) < settings.warningBytes ? 'warning' : null;
  }

  function fresh(at) {
    const age = clock() - time(at);
    return age >= 0 && age <= staleMs;
  }

  function update() {
    discussion = comparisons(data, latest, labels);
    if (!pressure) {
      const old = samples(data, 'volume').findLast(item => !latest?.volume || item.observedAt < latest.volume.observedAt);
      const severity = old && grade(old.availableBytes);
      if (severity) pressure = { id: 'volume-pressure', key: old.key, severity, at: old.observedAt, availableBytes: old.availableBytes };
    }
    if (latest?.volume) {
      const volume = latest.volume;
      if (fresh(volume.observedAt)) {
        const severity = grade(volume.availableBytes);
        if (severity) pressure = { id: 'volume-pressure', key: volume.key, severity, at: volume.observedAt, availableBytes: volume.availableBytes };
        else if (pressure?.key === volume.key) pressure = null;
      }
    }
    const day = discussion.windows.find(window => window.window === 'day');
    if (day.state === 'comparable' && fresh(day.to)) {
      const projects = day.projects.filter(project => BigInt(project.changeBytes) >= settings.growthBytes);
      if (projects.length) growthAlert = { id: 'project-growth', key: latest.inventory.scope, severity: 'warning',
        at: day.to, from: day.from, projects };
      else if (growthAlert?.key === latest.inventory.scope) growthAlert = null;
    } else if (!growthAlert) {
      const inventory = samples(data, 'inventory');
      const old = inventory.at(-1);
      const comparison = old && previous(inventory, old, DAY, DAY / 4, 'at', 'scope');
      const projects = comparison?.match && growth(old, comparison.match, labels)?.projects
        .filter(project => BigInt(project.changeBytes) >= settings.growthBytes);
      if (projects?.length) growthAlert = { id: 'project-growth', key: old.scope, severity: 'warning',
        at: old.at, from: comparison.match.at, projects };
    }
  }

  async function writePending() {
    const { row } = pending;
    pending = null;
    working = true;
    let nextData = data;
    let nextStatus = 'available';
    let lock;
    let ownedLock;
    let lockIdentity;
    try {
      const { directory, identity } = await ownedDirectory(io, home, conflicts);
      const guard = async () => {
        if (fileIdentity(await ordinaryDirectory(io, directory)) !== identity || conflicts(directory)) throw new StoreIssue('unavailable');
      };
      const file = path.join(directory, `${boardKey}.json`);
      lock = `${file}.lock`;
      try { ownedLock = await io.open(lock, 'wx', 0o600); } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // Reads of the last sealed file can proceed during another writer's lease.
        await guard();
        const current = await readOwned(io, file, limits);
        await guard();
        nextData = trim(current, clock(), limits);
        throw new StoreIssue('busy');
      }
      lockIdentity = fileIdentity(await ownedLock.stat({ bigint: true }));
      await ownedLock.writeFile(`${process.pid} ${new Date(clock()).toISOString()}\n`, 'utf8');
      await guard();
      const current = await readOwned(io, file, limits);
      await guard();
      nextData = trim(current, clock(), limits);
      const saved = row && add(nextData, row, limits);
      if (saved) {
        await atomicOwnedWrite(io, file, saved.text, guard);
        nextData = saved.next;
      }
    } catch (error) {
      nextStatus = error instanceof StoreIssue ? error.state : error.code === 'EEXIST' ? 'staged' : 'unavailable';
    } finally {
      if (ownedLock) {
        try {
          await ownedLock.close();
          if (lockIdentity) await releaseFile(io, lock, lockIdentity);
        } catch { nextStatus = 'unavailable'; }
      }
      data = nextData;
      status = nextStatus;
      working = false;
      update();
      if (pending && !closed) void writePending();
    }
  }

  function observe(input) {
    if (closed) return;
    latest = rowFrom(input);
    observedAt = hasTime(input.at) ? input.at : null;
    labels = new Map((input.inventory?.projects || []).map(project => [project.key, project.label]));
    update();
    if (!fresh(observedAt) || clock() - lastAttempt < limits.cadenceMs || (!latest && status === 'available')) return;
    lastAttempt = clock();
    pending = { row: latest };
    if (status === 'waiting') status = 'loading';
    if (!working) void writePending();
  }

  function alerts() {
    const view = (entry, currentKey, valid) => {
      const status = !fresh(entry.at) ? 'stale' : !valid ? 'unverified' : currentKey !== entry.key ? 'incompatible' : null;
      const { key, ...publicEntry } = entry;
      return { ...publicEntry, suppressed: status !== null, reason: status };
    };
    return [pressure && view(pressure, latest?.volume?.key, !!latest?.volume),
      growthAlert && view(growthAlert, latest?.inventory?.scope, discussion.windows[1].state === 'comparable')].filter(Boolean);
  }

  function snapshot() {
    return { status, configurationWarning: settings.warning, sampledAt: observedAt, storedAt: data.detail.at(-1)?.at || data.daily.at(-1)?.at || null,
      thresholds: { warningGiB: settings.warningGiB, criticalGiB: settings.criticalGiB, growthGiB: settings.growthGiB },
      ...discussion, alerts: alerts() };
  }

  function setThresholds({ warningGiB, criticalGiB, growthGiB }) {
    if (settings.warningGiB === warningGiB && settings.criticalGiB === criticalGiB && settings.growthGiB === growthGiB) return;
    const warning = settings.warning;
    settings = { ...thresholds(JSON.stringify({ warningGiB, criticalGiB, growthGiB })), warning };
    update();
  }

  function stop() { closed = true; pending = null; }
  return { observe, snapshot, alerts, setThresholds, stop };
}

module.exports = { createStorageHistory, LIMITS, thresholds };
