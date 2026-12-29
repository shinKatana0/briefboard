'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { LIMITS } = require('./storage-inventory');

const MIB = 1024 ** 2;
const GIB = 1024n ** 3n;
const STORE_BYTES = 32768;
const MAX_PROJECTS = 32;
const GRANT_MS = 120000;
const TOKEN = /^[a-f0-9]{64}$/;
const TASK = /^T-\d{4}$/;
const REVISION = /^(?:default|[a-f0-9-]{36})$/;
const LOCAL_LINUX = new Set([0xef53n, 0x58465342n, 0x9123683en, 0xf2f52010n, 0x2fc12fc1n, 0x01021994n, 0x794c7630n]);
const SCAN_MAX = Object.freeze({ entries: 40000, files: 25000, directories: 3000, timeMs: 20000, largest: 16 });
const DEFAULTS = Object.freeze({
  warningGiB: 50, criticalGiB: 20, growthGiB: 5, projectGiB: 0, temporaryGiB: 0,
  segmentMiB: 20, runMiB: 100, successfulDays: 7, scratchGraceHours: 24, cleanupAutomatic: false,
  heavyProfiles: [], entries: LIMITS.entries, files: LIMITS.files, directories: LIMITS.directories,
  timeMs: LIMITS.timeMs, largest: LIMITS.largest, releases: [],
});

const integer = (value, from, to) => Number.isSafeInteger(value) && value >= from && value <= to;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const token = (value, pattern) => typeof value === 'string' && pattern.test(value);
const limit = (min, max) => value => integer(value, min, max);
const cleanProfile = value => typeof value === 'string' && value.length > 0 && value.length <= 100 && !/[\x00-\x1f\x7f]/.test(value);
const failed = (code, detail) => Object.assign(Error(code), { policyCode: code, policyDetail: detail });
const normalizePath = file => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const newState = () => ({ version: 1, revision: 'default', defaults: {}, projects: {} });

function scopeKey(file) {
  return createHash('sha256').update(normalizePath(file)).digest('hex');
}

function releasesValid(values) {
  if (!Array.isArray(values) || values.length > 8) return false;
  const targets = new Set();
  return values.every(row => {
    if (!plain(row) || Object.keys(row).length !== 5 ||
        !['win32', 'linux', 'darwin'].includes(row.platform) || !token(row.channel, /^[a-z0-9-]{1,24}$/) ||
        !integer(row.slots, 1, 3) || !Array.isArray(row.releases) || row.releases.length > 4 ||
        !['x64', 'arm64'].includes(row.arch)) return false;
    const target = [row.platform, row.arch, row.channel].join('/');
    if (targets.has(target)) return false;
    targets.add(target);
    const versions = new Set();
    return row.releases.every(entry => {
      if (!plain(entry) || Object.keys(entry).length !== 3 || !token(entry.version, /^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,63}$/)) return false;
      const known = entry.verifiedAt !== null || entry.sha256 !== null;
      if (known && (!token(entry.verifiedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d\d\dZ$/) ||
          !Number.isFinite(Date.parse(entry.verifiedAt)) || !token(entry.sha256, TOKEN))) return false;
      if (versions.has(entry.version)) return false;
      versions.add(entry.version);
      return true;
    });
  });
}

const FIELDS = {
  warningGiB: limit(1, 1000000), criticalGiB: limit(1, 1000000), growthGiB: limit(1, 1000000),
  projectGiB: limit(0, 1000000), temporaryGiB: limit(0, 1000000),
  segmentMiB: limit(1, 20), runMiB: limit(1, 100), successfulDays: limit(1, 365),
  scratchGraceHours: limit(1, 8760), cleanupAutomatic: value => typeof value === 'boolean',
  heavyProfiles: value => Array.isArray(value) && value.length <= 12 && value.every(cleanProfile) && new Set(value).size === value.length,
  entries: limit(1, SCAN_MAX.entries), files: limit(1, SCAN_MAX.files), directories: limit(1, SCAN_MAX.directories),
  timeMs: limit(100, SCAN_MAX.timeMs), largest: limit(1, SCAN_MAX.largest), releases: releasesValid,
};

function validValues(values) {
  return plain(values) && Object.entries(values).every(([key, value]) => Object.hasOwn(FIELDS, key) && FIELDS[key](value));
}

function validCombination(values) {
  return values.criticalGiB <= values.warningGiB && values.segmentMiB <= values.runMiB &&
    values.runMiB % values.segmentMiB === 0 && values.runMiB / values.segmentMiB <= 5 && values.files <= values.entries;
}

function validateState(value, defaults) {
  if (!plain(value) || Object.keys(value).length !== 4 || value.version !== 1 || !token(value.revision, REVISION) ||
      !validValues(value.defaults) || !plain(value.projects) || Object.keys(value.projects).length > MAX_PROJECTS) return false;
  const base = { ...defaults, ...value.defaults };
  return validCombination(base) && Object.entries(value.projects).every(([key, data]) =>
    token(key, TOKEN) && validValues(data) && validCombination({ ...base, ...data }));
}

function planReleases(settings, verifiedRelease) {
  return settings.releases.flatMap(target => {
    const ordered = target.releases.filter(item => item.verifiedAt !== null && verifiedRelease(target, item))
      .sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt) || a.version.localeCompare(b.version));
    return target.releases.map(item => {
      const rank = ordered.indexOf(item);
      return { platform: target.platform, arch: target.arch, channel: target.channel, version: item.version,
        recommendation: rank < 0 ? 'needs-review' : rank === 0 ? 'latest' : rank <= target.slots ? 'rollback' : 'verified-history' };
    });
  });
}

function identity(stat) { return [stat.dev, stat.ino, stat.birthtimeNs].join(':'); }
function stamp(stat) { return [identity(stat), stat.ctimeNs, stat.mtimeNs, stat.mode, stat.uid, stat.nlink, stat.size].join(':'); }

async function ordinaryDirectory(file) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino <= 0n ||
      normalizePath(await fs.realpath(file)) !== normalizePath(file)) throw failed('storage-policy-unavailable');
  return stat;
}

function owned(stat) {
  return process.platform === 'win32' || stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o077n);
}

function createStoragePolicy({ home, boardProject, scopes, profiles, conflicts = () => false, thresholds = {},
  verifyScopes, windowsAuthority, verifiedRelease = () => false, io = fs }) {
  const base = { ...DEFAULTS, ...Object.fromEntries(['warningGiB', 'criticalGiB', 'growthGiB']
    .filter(key => FIELDS[key](thresholds[key])).map(key => [key, thresholds[key]])) };
  const boardKey = scopeKey(boardProject);
  const directory = path.join(home, 'storage-policy');
  const file = path.join(directory, 'settings.json');
  const lock = path.join(directory, 'settings.lock');
  let state = newState();
  let warning = null;
  let warningDetail = null;
  let verifiedState = false;
  let savedSignature = null;
  let reading;
  let readResult;
  let readingFresh = false;
  let writing = false;

  const scopeRows = () => [...new Map([{ root: boardProject, label: null }, ...scopes()]
    .map(row => [scopeKey(row.root), { key: scopeKey(row.root), label: row.label }])).values()];
  const effective = (key = boardKey) => ({ ...base, ...state.defaults, ...state.projects[key] });

  const contains = (parent, child) => {
    const relative = path.relative(normalizePath(parent), normalizePath(child));
    return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
  };
  async function authority(names) {
    if (process.platform !== 'win32') return;
    if (!windowsAuthority) throw failed('storage-policy-held');
    const approved = await Promise.all(names.map(async name => {
      try {
        const stat = await fs.lstat(name, { bigint: true });
        return { name, key: identity(stat), changed: stat.ctimeNs };
      } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }));
    const found = approved.filter(Boolean);
    const result = await windowsAuthority(found.map(row => row.name));
    if (result !== true && !result?.ok) {
      const detail = token(result?.reason, /^[a-z-]{1,48}$/) ? result.reason : null;
      const scope = token(result?.scope, /^[a-z-]{1,20}$/) ? result.scope : null;
      throw failed('storage-policy-held', detail ? { reason: detail, scope } : null);
    }
    for (const observed of found) {
      const after = await fs.lstat(observed.name, { bigint: true });
      if (identity(after) !== observed.key || after.ctimeNs !== observed.changed) throw failed('storage-policy-held');
    }
  }

  async function ordinaryStore(create, freshAuthority = false) {
    const overlap = project => contains(project, directory) || contains(directory, project);
    if (!['linux', 'win32'].includes(process.platform) ||
        (process.platform === 'win32' && !/^[a-z]:\\[^\\]/i.test(home)) ||
        conflicts(directory) || contains(boardProject, home) || contains(home, boardProject) || scopes().some(row => overlap(row.root))) {
      throw failed('storage-policy-held');
    }
    const ancestors = [];
    for (let dir = home; ; dir = path.dirname(dir)) {
      ancestors.push(dir);
      if (dir === path.dirname(dir)) break;
    }
    const observed = [];
    for (const dir of ancestors.reverse()) {
      const stat = await ordinaryDirectory(dir);
      if (process.platform === 'linux' && (stat.uid !== 0n && stat.uid !== BigInt(process.getuid()) ||
          (stat.mode & 0o022n) && !(stat.mode & 0o1000n))) throw failed('storage-policy-held');
      // Sibling creation changes directory timestamps. Cached reads publish
      // verified bytes and still require the same ancestry, owner and mode.
      observed.push([identity(stat), stat.mode, stat.uid].join(':'));
    }
    let stat;
    try { stat = await ordinaryDirectory(directory); } catch (error) {
      if (error.code !== 'ENOENT' || !create) throw error;
    }
    // Do not inspect a leaf through an unsafe parent. A default board with no
    // saved file returns before the native ACL/filesystem admission.
    const leaf = create ? null : await io.lstat(file, { bigint: true });
    const signature = leaf ? [...observed, identity(stat), stat.mode, stat.uid, stamp(leaf)].join('|') : null;
    const physicalProject = await fs.realpath(boardProject);
    if (contains(physicalProject, home) || contains(home, physicalProject) || normalizePath(physicalProject) !== normalizePath(boardProject)) {
      throw failed('storage-policy-held');
    }
    const cached = !create && !freshAuthority && signature === savedSignature;
    if (!cached && process.platform === 'linux' && !LOCAL_LINUX.has((await io.statfs(home, { bigint: true })).type)) {
      throw failed('storage-policy-held');
    }
    if (create) {
      if (verifyScopes ? !await verifyScopes() : scopes().length) throw failed('storage-policy-held');
      if (!stat) {
        await authority([home]);
        try { await fs.mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        stat = await ordinaryDirectory(directory);
      }
    }
    if (!owned(stat)) throw failed('storage-policy-unavailable');
    if (!cached) await authority([home, directory, file]);
    const key = identity(stat);
    const guard = async () => {
      if (conflicts(directory) || identity(await ordinaryDirectory(directory)) !== key) throw failed('storage-policy-unavailable');
    };
    return { guard, signature, cached, leafStamp: leaf ? stamp(leaf) : null };
  }

  async function read(expected = null) {
    const stat = await fs.lstat(file, { bigint: true });
    if (expected !== null && stamp(stat) !== expected) throw failed('storage-policy-unavailable');
    const size = Number(stat.size);
    const stable = next => next.isFile() && next.nlink === 1n && owned(next) && next.size === stat.size &&
      identity(next) === identity(stat) && next.mtimeNs === stat.mtimeNs;
    if (!stable(stat) || size > STORE_BYTES) throw failed('storage-policy-corrupt');
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      if (!stable(await handle.stat({ bigint: true }))) throw failed('storage-policy-unavailable');
      const buffer = Buffer.alloc(size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== size || !stable(await handle.stat({ bigint: true })) || !stable(await fs.lstat(file, { bigint: true }))) throw failed('storage-policy-unavailable');
      let value;
      try { value = JSON.parse(buffer.subarray(0, size).toString('utf8')); } catch { throw failed('storage-policy-corrupt'); }
      if (!validateState(value, base) || value.revision === 'default') throw failed('storage-policy-corrupt');
      return value;
    } finally { await handle.close(); }
  }

  function reload({ freshAuthority = false } = {}) {
    if (writing) return Promise.resolve(false);
    if (reading && freshAuthority && !readingFresh) {
      return readResult.then(() => reading && !readingFresh ? false : reload({ freshAuthority: true }));
    }
    if (!reading) {
      readingFresh = freshAuthority;
      let timer;
      const elapsed = new Promise(resolve => {
        timer = setTimeout(() => { warning = 'storage-policy-unavailable'; warningDetail = null; resolve(false); }, 2500);
        timer.unref();
      });
      reading = (async () => {
        try {
          const source = await ordinaryStore(false, freshAuthority);
          if (!source.cached) {
            const observed = await read(source.leafStamp);
            await source.guard();
            state = observed;
            verifiedState = true;
            savedSignature = source.signature;
          }
          warning = null;
          warningDetail = null;
          return true;
        } catch (error) {
          savedSignature = null;
          warningDetail = error.policyDetail || null;
          if (error.code === 'ENOENT' && !verifiedState) warning = null;
          else warning = error.policyCode || 'storage-policy-unavailable';
          return warning === null;
        } finally { clearTimeout(timer); reading = null; readingFresh = false; }
      })();
      readResult = Promise.race([reading, elapsed]);
    }
    return readResult;
  }

  async function change({ scope, revision, values }, preview = false) {
    if (!token(revision, REVISION) || (scope !== 'global' && !scopeRows().some(row => row.key === scope)) ||
        (values !== null && (!validValues(values) || values.heavyProfiles?.some(item => !profiles().includes(item))))) {
      throw failed('storage-policy-invalid');
    }
    function edited(current) {
      if (current.revision !== revision) throw failed('storage-policy-stale');
      const next = { ...current, defaults: current.defaults, projects: { ...current.projects } };
      if (scope === 'global') next.defaults = values || {};
      else if (values === null || !Object.keys(values).length) delete next.projects[scope];
      else next.projects[scope] = values;
      if (!validateState(next, base)) throw failed('storage-policy-invalid');
      return next;
    }
    if (preview) {
      await reload();
      if (warning) throw failed(warning);
      return view(edited(state));
    }
    if (writing) throw failed('storage-policy-busy');
    writing = true;
    let lease;
    let leaseIdentity;
    let staging;
    let stagingIdentity;
    let guard;
    try {
      if (reading) await readResult;
      if (reading) throw failed('storage-policy-unavailable');
      ({ guard } = await ordinaryStore(true));
      lease = await fs.open(lock, 'wx', 0o600);
      leaseIdentity = identity(await lease.stat({ bigint: true }));
      let current;
      try { current = await read(); } catch (error) {
        if (error.code !== 'ENOENT' || verifiedState) throw error;
        current = newState();
      }
      const next = edited(current);
      next.revision = randomUUID();
      const text = JSON.stringify(next) + '\n';
      if (Buffer.byteLength(text) > STORE_BYTES) throw failed('storage-policy-invalid');
      staging = path.join(directory, 'settings.stage');
      const output = await fs.open(staging, 'wx', 0o600);
      try {
        stagingIdentity = identity(await output.stat({ bigint: true }));
        await output.writeFile(text, 'utf8');
        await output.sync();
      } finally { await output.close(); }
      await guard();
      if (identity(await fs.lstat(staging, { bigint: true })) !== stagingIdentity) throw failed('storage-policy-unavailable');
      await fs.rename(staging, file);
      staging = null;
      state = next;
      verifiedState = true;
      savedSignature = null;
      warning = null;
      warningDetail = null;
      return view();
    } catch (error) {
      if (error.policyCode) throw error;
      throw failed(error.code === 'EEXIST' ? 'storage-policy-busy' : 'storage-policy-unavailable');
    } finally {
      if (staging && stagingIdentity) await removeOwned(staging, stagingIdentity, guard);
      if (lease) { await lease.close().catch(() => {}); await removeOwned(lock, leaseIdentity, guard); }
      writing = false;
    }
  }

  async function removeOwned(file, key, guard) {
    try {
      await guard();
      const stat = await fs.lstat(file, { bigint: true });
      if (stat.isFile() && stat.nlink === 1n && identity(stat) === key) await fs.unlink(file);
    } catch { /* Leave unidentified or unavailable staging in place */ }
  }

  function view(selected = state) {
    const globals = { ...base, ...selected.defaults };
    return { revision: selected.revision, warning, warningDetail, boardKey, globals, defaults: selected.defaults,
      projects: scopeRows().map(row => {
        const overrides = selected.projects[row.key] || {};
        const effective = { ...globals, ...overrides };
        return { ...row, overrides, effective, releasePlan: planReleases(effective, verifiedRelease) };
      }),
      profiles: profiles().filter(cleanProfile).slice(0, 32), scanMax: SCAN_MAX,
      releasePlan: planReleases(globals, verifiedRelease) };
  }

  return { reload, change, view, effective, revision: () => state.revision, warning: () => writing ? 'storage-policy-busy' : warning };
}

function createStorageAdmission({ policy, observe, projectBudget, clock = () => performance.now(), wallClock = Date.now }) {
  let refusal = null;
  let grant = null;
  function current(item) { return item && item.until > clock() && item.revision === policy.revision(); }
  function view() {
    if (!current(refusal)) return null;
    const { volume, until, ...info } = refusal;
    return { ...info, overrideAvailable: volume !== null && !policy.warning(),
      overrideReady: Boolean(current(grant) && grant.id === refusal.id) };
  }
  function authorize(id) {
    if (policy.warning() || !current(refusal) || refusal.id !== id || !refusal.volume || current(grant) && grant.id === id) return false;
    grant = { ...refusal };
    return true;
  }
  async function check({ taskId, profile, ownerLocal }) {
    if (!TASK.test(taskId)) return {};
    await policy.reload();
    const config = policy.effective();
    if (!config.heavyProfiles.includes(profile)) return {};
    if (policy.warning()) return { reason: 'storage-policy-unavailable' };
    const revision = policy.revision();
    const seen = await observe(taskId);
    const reverified = await policy.reload({ freshAuthority: true });
    if (reverified === false || revision !== policy.revision() || policy.warning()) return { reason: 'storage-policy-unavailable' };
    const available = seen?.availableBytes != null ? BigInt(seen.availableBytes) : null;
    const critical = BigInt(config.criticalGiB) * GIB;
    const usage = config.projectGiB ? projectBudget?.(seen) : null;
    const reason = available === null ? 'storage-capacity-unverified' :
      available < critical ? 'storage-critical' :
      config.temporaryGiB && available - BigInt(config.temporaryGiB) * GIB < critical ? 'storage-planned-budget' :
      usage != null && BigInt(usage) >= BigInt(config.projectGiB) * GIB ? 'storage-project-budget' : null;
    if (!reason) {
      if (refusal?.taskId === taskId && refusal.profile === profile) {
        if (grant?.id === refusal.id) grant = null;
        refusal = null;
      }
      return {};
    }
    const volume = seen?.key || null;
    const match = current(grant) && grant.taskId === taskId && grant.profile === profile && grant.volume === volume && grant.reason === reason;
    if (ownerLocal && match) {
      const candidate = grant;
      return { claim() {
        if (grant === candidate) grant = null;
        if (refusal?.id === candidate.id) refusal = null;
      }, valid: () => grant === candidate && current(candidate) && !policy.warning() };
    }
    if (ownerLocal && (!current(refusal) || refusal.taskId !== taskId || refusal.profile !== profile || refusal.volume !== volume || refusal.reason !== reason)) {
      if (grant?.id === refusal?.id) grant = null;
      refusal = { id: randomUUID(), taskId, profile, volume, revision, reason,
        availableBytes: seen?.availableBytes ?? null, until: clock() + GRANT_MS,
        expiresAt: new Date(wallClock() + GRANT_MS).toISOString() };
    }
    return { reason };
  }
  return { check, view, authorize };
}

module.exports = { createStoragePolicy, createStorageAdmission, scopeKey, DEFAULTS, SCAN_MAX, MIB };
