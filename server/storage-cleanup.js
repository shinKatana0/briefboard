'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { RETAIN_DAYS, SEGMENT_BYTES } = require('./ordinary-session-log');

const DAY = 24 * 60 * 60 * 1000;
const TICK_MS = 15 * 60 * 1000;
const PLAN_MS = 5 * 60 * 1000;
const MAX_RUNS = 128;
const MAX_PLAN = 8;
const MAX_HISTORY = 20;
const MAX_STATE = 512 * 1024;
const RUN = /^(T-\d{4})-ordinary-([a-f0-9]{32})$/;
const SEGMENT = /^segment-[1-9]\d{0,15}\.log$/;
const TOKEN = /^[a-f0-9]{32}$/;
const LOCAL_LINUX = new Set([0xef53n, 0x58465342n, 0x9123683en, 0xf2f52010n, 0x2fc12fc1n, 0x01021994n, 0x794c7630n]);
const OPEN_READ = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) |
  (fs.constants.O_NONBLOCK ?? 0);

function id() {
  return randomUUID().replaceAll('-', '');
}

function refusal(code = 'identity-changed') {
  return Object.assign(new Error(code), { cleanupCode: code });
}

function stat(name) {
  return fs.lstatSync(name, { bigint: true });
}

function signature(s) {
  if (s.ino < 1n || typeof s.birthtimeNs !== 'bigint') throw refusal('identity-unavailable');
  return { dev: String(s.dev), ino: String(s.ino), birthtimeNs: String(s.birthtimeNs) };
}

function matches(s, expected) {
  return Object.entries(signature(s)).every(([key, value]) => expected?.[key] === value);
}

function contains(root, name, platform) {
  const key = value => platform === 'win32' ? value.toLowerCase() : value;
  const relative = path.relative(key(root), key(name));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function missing(name) {
  try {
    stat(name);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw refusal('destination-present');
}

function exactFile(s, expected, { moved = false } = {}) {
  return s.isFile() && s.nlink === 1n && matches(s, expected) &&
    String(s.uid) === expected.uid && String(s.mode) === expected.mode && String(s.size) === String(expected.bytes) &&
    String(s.mtimeNs) === expected.mtimeNs && (moved || String(s.ctimeNs) === expected.ctimeNs);
}

function observeFile(s, name) {
  if (!s.isFile() || s.nlink !== 1n || s.size < 0n || s.size > BigInt(SEGMENT_BYTES)) {
    throw refusal('foreign-or-linked');
  }
  return {
    name, ...signature(s), uid: String(s.uid), mode: String(s.mode), bytes: Number(s.size),
    mtimeNs: String(s.mtimeNs), ctimeNs: String(s.ctimeNs),
  };
}

function openFile(name, expected) {
  if (!exactFile(stat(name), expected)) throw refusal('foreign-or-linked');
  const fd = fs.openSync(name, OPEN_READ);
  try {
    if (!exactFile(fs.fstatSync(fd, { bigint: true }), expected)) throw refusal();
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function flushDirectory(name) {
  if (process.platform !== 'linux') return;
  const fd = fs.openSync(name, OPEN_READ | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function save(stateFile, state, first = false) {
  const content = JSON.stringify(state) + '\n';
  if (Buffer.byteLength(content) > MAX_STATE) throw refusal('record-capacity');
  const to = first ? stateFile : path.join(path.dirname(stateFile), 'state.pending');
  const fd = fs.openSync(to, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!first) fs.renameSync(to, stateFile);
  flushDirectory(path.dirname(stateFile));
}

function readState(name) {
  const before = stat(name);
  const known = observeFile(before, 'state.json');
  if (known.bytes > MAX_STATE) throw refusal('state-unavailable');
  const fd = openFile(name, known);
  try {
    const body = Buffer.alloc(known.bytes);
    if (fs.readSync(fd, body, 0, body.length, 0) !== body.length ||
        !exactFile(fs.fstatSync(fd, { bigint: true }), known)) throw refusal('state-unavailable');
    const value = JSON.parse(body);
    if (value.version !== 1 || !Number.isSafeInteger(value.revision) ||
        typeof value.policy?.automatic !== 'boolean' || !validDays(value.policy.days) ||
        !Array.isArray(value.records) || value.records.length > MAX_RUNS ||
        !Array.isArray(value.history) || value.history.length > MAX_HISTORY) throw refusal('state-unavailable');
    return value;
  } finally {
    fs.closeSync(fd);
  }
}

function validDays(days) {
  return Number.isInteger(days) && days >= 1 && days <= 365;
}

function reason(error) {
  if (error.cleanupCode) return error.cleanupCode;
  if (error.code === 'ENOENT') return 'missing-or-changed';
  if (['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(error.code)) return 'locked-or-unavailable';
  if (error.code === 'EXDEV') return 'foreign-volume';
  return 'operation-unavailable';
}

function createStorageCleanup({
  project, home, enabled = false, local = true, platform = process.platform,
  getWindowsAuthority, now = Date.now, tickMs = TICK_MS, logger = console,
  previewLabels = [], projectRoots = [], checkConfiguredRoots, moveCandidate = fs.renameSync,
}) {
  const projectPath = path.resolve(project);
  const homePath = path.resolve(home);
  const projectKey = createHash('sha256')
    .update(platform === 'win32' ? projectPath.toLowerCase() : projectPath).digest('hex');
  const managed = path.join(homePath, 'disposable-v1');
  const base = path.join(managed, projectKey);
  const captures = path.join(base, 'captures');
  const quarantine = path.join(base, 'quarantine');
  const stateFile = path.join(base, 'state.json');
  const lockFile = path.join(base, 'cleanup.lock');
  const uid = typeof process.getuid === 'function' ? BigInt(process.getuid()) : null;
  const writablePlatform = platform === 'linux' || (platform === 'win32' && Boolean(getWindowsAuthority));
  let activePlan = null;
  let timer = null;
  let stopped = false;
  let busy = false;
  let lastRefusal = null;
  let windowsAuthorityRefused = false;
  let configuredScope = null;

  function directory(name, expected, privateDir = true) {
    const s = stat(name);
    if (!s.isDirectory() || (expected && !matches(s, expected))) throw refusal('directory-changed');
    if (platform === 'linux' && privateDir &&
        (uid === null || s.uid !== uid || (s.mode & 0o077n) !== 0n)) throw refusal('namespace-unverified');
    return signature(s);
  }

  function checkHome() {
    if (!local || homePath.length > 900 ||
        (platform === 'win32' && !/^[a-z]:\\[^\\]/i.test(homePath)) ||
        contains(projectPath, homePath, platform) || contains(homePath, projectPath, platform)) {
      throw refusal('namespace-unverified');
    }
    const overlaps = root => contains(root, base, platform) || contains(base, root, platform);
    if (projectRoots.some(overlaps)) throw refusal('namespace-unverified');
    const parents = [];
    for (let name = homePath; ; name = path.dirname(name)) {
      parents.push(name);
      if (name === path.dirname(name)) break;
    }
    for (const name of parents.reverse()) {
      const s = stat(name);
      if (!s.isDirectory()) throw refusal('namespace-unverified');
      if (platform === 'linux' &&
          ((s.uid !== uid && s.uid !== 0n) || ((s.mode & 0o022n) && !(s.mode & 0o1000n)))) {
        throw refusal('namespace-unverified');
      }
    }
    const physicalHome = fs.realpathSync.native(homePath);
    const key = value => platform === 'win32' ? value.toLowerCase() : value;
    if (key(physicalHome) !== key(homePath)) throw refusal('namespace-unverified');
    const physicalProject = fs.realpathSync.native(projectPath);
    if (contains(physicalProject, homePath, platform) || contains(homePath, physicalProject, platform)) {
      throw refusal('namespace-unverified');
    }
    if (platform === 'linux' && !LOCAL_LINUX.has(fs.statfsSync(homePath, { bigint: true }).type)) {
      throw refusal('namespace-unverified');
    }
  }

  function privateMkdir(name) {
    try {
      fs.mkdirSync(name, { mode: 0o700 });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return false;
    }
  }

  function load(create = false) {
    checkHome();
    if (create) privateMkdir(managed);
    directory(managed);
    if (create && privateMkdir(base)) {
      fs.mkdirSync(captures, { mode: 0o700 });
      fs.mkdirSync(quarantine, { mode: 0o700 });
      const namespace = { base: directory(base), captures: directory(captures), quarantine: directory(quarantine) };
      save(stateFile, {
        version: 1, projectKey, namespace, revision: 0,
        policy: { automatic: false, days: RETAIN_DAYS },
        records: [], history: [], intent: null,
      }, true);
    }
    directory(base);
    if (platform === 'linux') {
      const ledger = stat(stateFile);
      if (ledger.uid !== uid || (ledger.mode & 0o077n) !== 0n) throw refusal('namespace-unverified');
    }
    const state = readState(stateFile);
    if (state.projectKey !== projectKey) throw refusal('namespace-unverified');
    verifyNamespace(state);
    return state;
  }

  function verifyNamespace(state) {
    checkHome();
    directory(managed);
    const root = directory(base, state.namespace?.base);
    if (!state.namespace?.base || !state.namespace?.captures || !state.namespace?.quarantine ||
        directory(captures, state.namespace.captures).dev !== root.dev ||
        directory(quarantine, state.namespace.quarantine).dev !== root.dev) {
      throw refusal('namespace-unverified');
    }
  }

  async function permitWrites() {
    checkHome();
    configuredScope = checkConfiguredRoots ? await checkConfiguredRoots() : projectRoots.length === 0;
    if (!configuredScope) throw refusal('configured-roots-unverified');
    if (platform === 'linux') return;
    if (platform !== 'win32' || windowsAuthorityRefused) throw refusal('namespace-unverified');
    const observed = [];
    for (const name of [homePath, managed, base, captures, quarantine, stateFile, path.join(base, 'state.pending')]) {
      try {
        const s = stat(name);
        observed.push({ name, identity: signature(s), changed: s.ctimeNs });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    await authorities(observed.map(row => row.name));
    checkHome();
    if (stopped || observed.some(row => {
      const current = stat(row.name);
      return !matches(current, row.identity) || current.ctimeNs !== row.changed;
    })) throw refusal('namespace-unverified');
  }

  async function withLock(action) {
    const state = load();
    await permitWrites();
    if (stopped) throw refusal('cleanup-stopped');
    verifyNamespace(state);
    const fd = fs.openSync(lockFile, 'wx', 0o600);
    let own;
    try {
      own = signature(fs.fstatSync(fd, { bigint: true }));
      missing(path.join(base, 'state.pending'));
      return await action(load());
    } finally {
      fs.closeSync(fd);
      if (own) {
        verifyNamespace(state);
        const current = stat(lockFile);
        if (!current.isFile() || current.nlink !== 1n || !matches(current, own)) throw refusal('lock-changed');
        fs.unlinkSync(lockFile);
      }
    }
  }

  function persist(state) {
    verifyNamespace(state);
    state.revision++;
    save(stateFile, state);
  }

  function captureRoot() {
    if (!local) return null;
    try {
      load();
      return captures;
    } catch {
      return null;
    }
  }

  async function prepareCaptureRoot() {
    if (!enabled || !local || stopped) return null;
    try {
      await permitWrites();
      if (stopped) return null;
      load(true);
      return captures;
    } catch (error) {
      lastRefusal = reason(error);
      return null;
    }
  }

  async function settled(dir, receipt) {
    if (!enabled || stopped || path.dirname(dir) !== captures || receipt.outcome !== 'success') return;
    try {
      await withLock(state => {
        const name = path.basename(dir);
        const match = RUN.exec(name);
        if (!match || match[1] !== receipt.taskId || match[2] !== receipt.runId ||
            receipt.producer !== 'briefing' || receipt.classification !== 'ordinary' ||
            !Number.isFinite(Date.parse(receipt.closedAt)) || !receipt.files.length || receipt.files.length > 5 ||
            state.records.some(record => record.name === name)) throw refusal('unproved-producer');
        if (state.records.length >= MAX_RUNS) throw refusal('record-capacity');
        const observedDir = directory(dir);
        if (observedDir.dev !== state.namespace.captures.dev ||
            observedDir.dev !== receipt.directory.dev || observedDir.ino !== receipt.directory.ino) {
          throw refusal('directory-changed');
        }
        const files = receipt.files.map(file => {
          if (!SEGMENT.test(file.name)) throw refusal('unproved-producer');
          const observed = observeFile(stat(path.join(dir, file.name)), file.name);
          if (observed.dev !== file.dev || observed.ino !== file.ino || observed.bytes !== file.bytes ||
              observed.mtimeNs !== file.mtimeNs || observed.ctimeNs !== file.ctimeNs || file.nlink !== 1) {
            throw refusal('identity-changed');
          }
          return observed;
        });
        const record = {
          name, directory: observedDir, files, completedAt: receipt.closedAt,
          receipt: observeFile(stat(path.join(dir, 'capture.json')), 'capture.json'),
        };
        observeRun(state, record);
        state.records.push(record);
        persist(state);
      });
    } catch (error) {
      lastRefusal = reason(error);
      logger.warn(`ordinary cleanup enrollment refused: ${lastRefusal}`);
    }
  }

  function checkContents(dir, names) {
    const expected = new Set(names);
    if (expected.size !== names.length) throw refusal('mixed-contents');
    const handle = fs.opendirSync(dir, { bufferSize: 8 });
    try {
      for (let index = 0; index <= names.length; index++) {
        const entry = handle.readSync();
        if (!entry) {
          if (expected.size) throw refusal('mixed-contents');
          return;
        }
        if (!entry.isFile() || !expected.delete(entry.name)) throw refusal('mixed-contents');
      }
      throw refusal('mixed-contents');
    } finally {
      handle.closeSync();
    }
  }

  function observeRun(state, record, held = new Set()) {
    verifyNamespace(state);
    if (!RUN.test(record?.name) || !Array.isArray(record.files) || !record.files.length ||
        record.files.length > 5 || record.files.some(file => !SEGMENT.test(file.name)) ||
        record.receipt?.name !== 'capture.json') throw refusal('unproved-producer');
    const dir = path.join(captures, record.name);
    if (directory(dir, record.directory).dev !== state.namespace.captures.dev) throw refusal('foreign-volume');
    const expected = [record.receipt, ...record.files.filter(file => !held.has(file.name))];
    checkContents(dir, expected.map(file => file.name));
    for (const file of expected) {
      if (file.dev !== record.directory.dev ||
          (platform === 'linux' && file.uid !== String(uid)) ||
          !exactFile(stat(path.join(dir, file.name)), file)) throw refusal('foreign-or-linked');
    }
    return dir;
  }

  function eligibility(state, record, currentTime) {
    const completed = Date.parse(record.completedAt);
    if (!Number.isFinite(completed) || completed > currentTime) return 'completion-unverified';
    if (currentTime - completed < state.policy.days * DAY) return 'retention';
    if (state.intent?.name === record.name || record.hold) return 'manual-recovery';
    try {
      observeRun(state, record);
      return null;
    } catch (error) {
      return reason(error);
    }
  }

  function makePlan(state) {
    const records = [];
    const skipped = {};
    const currentTime = now();
    for (const record of state.records) {
      const cause = records.length < MAX_PLAN ? eligibility(state, record, currentTime) : 'batch-limit';
      if (cause) skipped[cause] = (skipped[cause] || 0) + 1;
      else records.push(record);
    }
    return { id: id(), revision: state.revision, expiresAt: currentTime + PLAN_MS, records, skipped };
  }

  function publicPlan(plan) {
    return {
      id: plan.id, expiresAt: new Date(plan.expiresAt).toISOString(), skipped: plan.skipped,
      candidates: plan.records.map(record => ({
        name: record.name, completedAt: record.completedAt,
        files: record.files.map(file => ({ name: file.name, bytes: String(file.bytes) })),
      })),
      logicalBytes: String(plan.records.reduce((sum, record) => sum + record.files.reduce((n, f) => n + f.bytes, 0), 0)),
      physicalBytes: null,
    };
  }

  function hints(inventory) {
    return (inventory?.lastComplete?.projects || []).filter(row => previewLabels.includes(row.label))
      .map(row => ({ label: row.label, coverage: row.coverage, logicalBytes: row.categories?.build || null }));
  }

  function view(inventory) {
    const result = {
      enabled, automaticAvailable: enabled && writablePlatform && !windowsAuthorityRefused && configuredScope !== false,
      policy: { automatic: false, days: RETAIN_DAYS },
      history: [], pending: null, plan: null,
      warning: lastRefusal || (projectRoots.length && configuredScope === null ? 'configured-roots-pending' : null),
      hints: hints(inventory), busy,
    };
    if (!enabled) return result;
    try {
      const state = load();
      result.policy = state.policy;
      result.history = state.history;
      if (state.intent) result.pending = { name: state.intent.name, quarantine: state.intent.quarantine };
      if (activePlan?.revision === state.revision && activePlan.expiresAt > now()) {
        result.plan = publicPlan(activePlan);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') result.warning = reason(error);
    }
    if (!writablePlatform && !result.warning) result.warning = 'preview-only-platform';
    if (configuredScope === false) result.warning = 'configured-roots-unverified';
    return result;
  }

  function preview(inventory) {
    if (enabled && !busy) {
      try {
        activePlan = makePlan(load());
      } catch (error) {
        activePlan = null;
        if (error.code !== 'ENOENT') lastRefusal = reason(error);
      }
    }
    return view(inventory);
  }

  function recordOutcome(state, outcome) {
    state.history.unshift({ ...outcome, at: new Date(now()).toISOString() });
    state.history.length = Math.min(state.history.length, MAX_HISTORY);
    persist(state);
  }

  async function authorities(names) {
    if (platform === 'linux') return;
    if (platform !== 'win32' || !getWindowsAuthority || !await getWindowsAuthority(names)) {
      if (platform === 'win32') windowsAuthorityRefused = true;
      throw refusal('namespace-unverified');
    }
  }

  async function removeRun(state, record, trigger, expiresAt) {
    const stillApproved = () => {
      if (stopped) throw refusal('cleanup-stopped');
      if (now() >= expiresAt) throw refusal('plan-expired');
    };
    stillApproved();
    const cause = eligibility(state, record, now());
    if (cause) {
      recordOutcome(state, { name: record.name, trigger, result: 'skipped', reason: cause, logicalBytes: '0' });
      return;
    }
    const dir = observeRun(state, record);
    await authorities([dir, path.join(dir, 'capture.json'), ...record.files.map(file => path.join(dir, file.name))]);
    stillApproved();
    observeRun(state, record);
    const isolateName = RUN.exec(record.name)[2];
    const isolate = path.join(quarantine, isolateName);
    stillApproved();
    fs.mkdirSync(isolate, { mode: 0o700 });
    const isolateId = directory(isolate);
    if (isolateId.dev !== record.directory.dev) throw refusal('foreign-volume');
    await authorities([isolate]);
    stillApproved();
    observeRun(state, record);
    directory(isolate, isolateId);
    stillApproved();
    state.intent = { name: record.name, quarantine: isolateName, directory: isolateId, files: record.files };
    persist(state);
    const held = new Set();
    const moved = [];
    let removed = 0;
    try {
      for (const file of record.files) {
        observeRun(state, record, held);
        directory(isolate, isolateId);
        const original = path.join(dir, file.name);
        const target = path.join(isolate, file.name);
        missing(target);
        const fd = openFile(original, file);
        try {
          directory(dir, record.directory);
          directory(isolate, isolateId);
          if (!exactFile(stat(original), file)) throw refusal();
          stillApproved();
          moveCandidate(original, target);
          missing(original);
          const observed = stat(target);
          if (!exactFile(observed, file, { moved: true }) ||
              !exactFile(fs.fstatSync(fd, { bigint: true }), { ...file, ctimeNs: String(observed.ctimeNs) })) {
            throw refusal();
          }
          moved.push({ ...file, ctimeNs: String(observed.ctimeNs) });
        } finally {
          fs.closeSync(fd);
        }
        held.add(file.name);
      }
      observeRun(state, record, held);
      flushDirectory(dir);
      flushDirectory(isolate);
      for (const [index, file] of moved.entries()) {
        directory(isolate, isolateId);
        checkContents(isolate, moved.slice(index).map(row => row.name));
        const target = path.join(isolate, file.name);
        const fd = openFile(target, file);
        try {
          stillApproved();
          fs.unlinkSync(target);
          missing(target);
          removed += file.bytes;
        } finally {
          fs.closeSync(fd);
        }
      }
      directory(isolate, isolateId);
      stillApproved();
      fs.rmdirSync(isolate);
      flushDirectory(quarantine);
      state.records = state.records.filter(row => row.name !== record.name);
      state.intent = null;
      recordOutcome(state, { name: record.name, trigger, result: 'removed', logicalBytes: String(removed) });
    } catch (error) {
      recordOutcome(state, { name: record.name, trigger, result: 'held', reason: reason(error), logicalBytes: String(removed) });
    }
  }

  async function execute(planId, trigger = 'manual') {
    if (!enabled || !writablePlatform || windowsAuthorityRefused || stopped || busy) return false;
    if (trigger === 'manual' && activePlan?.id !== planId) return false;
    busy = true;
    try {
      if (trigger === 'automatic' && !load().policy.automatic) return false;
      return await withLock(async state => {
        const plan = trigger === 'automatic' && state.policy.automatic ? makePlan(state) : activePlan;
        if (!plan || (trigger === 'manual' && planId !== plan.id) ||
            (trigger === 'automatic' && !state.policy.automatic) ||
            plan.revision !== state.revision || plan.expiresAt <= now() ||
            !plan.records.length || state.intent) return false;
        activePlan = null;
        for (const record of plan.records) {
          if (stopped || state.intent) break;
          try {
            await removeRun(state, record, trigger, plan.expiresAt);
          } catch (error) {
            recordOutcome(state, { name: record.name, trigger, result: 'held', reason: reason(error), logicalBytes: '0' });
          }
        }
        return true;
      });
    } catch (error) {
      if (error.code !== 'ENOENT') lastRefusal = reason(error);
      return false;
    } finally {
      busy = false;
    }
  }

  async function setPolicy({ automatic, days }) {
    if (!enabled || stopped || busy || typeof automatic !== 'boolean' || !validDays(days) ||
        (automatic && (!writablePlatform || windowsAuthorityRefused))) return false;
    try {
      try {
        load();
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await permitWrites();
        load(true);
      }
      return await withLock(state => {
        state.policy = { automatic, days };
        activePlan = null;
        persist(state);
        return true;
      });
    } catch (error) {
      lastRefusal = reason(error);
      return false;
    }
  }

  function start() {
    if (!enabled || !local || !writablePlatform || stopped || timer) return;
    timer = setInterval(() => { void execute(null, 'automatic'); }, tickMs);
    timer.unref();
  }

  function stop() {
    clearInterval(timer);
    stopped = true;
  }

  return { captureRoot, prepareCaptureRoot, enrolled: enabled && local, settled, view, preview, execute, setPolicy, start, stop };
}

module.exports = { createStorageCleanup, validDays, TOKEN };
