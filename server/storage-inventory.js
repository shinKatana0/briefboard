'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { performance } = require('node:perf_hooks');
const { createHash } = require('node:crypto');
const { termSafe } = require('./trace');

const LIMITS = Object.freeze({ roots: 12, directories: 1000, files: 10000, entries: 15000, depth: 32, timeMs: 12000, largest: 8 });
const REFRESH_MS = 15 * 60 * 1000;
const LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,47}$/u;
const LOCAL_LINUX = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'f2fs', 'zfs', 'tmpfs', 'overlay']);
const BLOCK_LINUX = new Set(['ext2', 'ext3', 'ext4']);
const CATEGORIES = ['repository', 'dependencies', 'build', 'unclassified'];
const HISTORY_POLICY = 'storage-logical-v1';
const WINDOWS_SYSTEM_ROOT = '\\\\?\\GLOBALROOT\\SystemRoot';
const WINDOWS_INSTALL_DIRECTORY = 'C:\\Windows';
const WINDOWS_INVENTORY_DRIVE = 'c:\\';
const WINDOWS_DRIVE_TIMEOUT_MS = 2500;
const FSUTIL_DRIVE_TIMEOUT_MS = 750;
const FSUTIL_FIXED_DRIVE_REPLIES = [
  Buffer.from('C: - Fixed Drive\r\n', 'ascii'),
  Buffer.from('C: - Fixed Drive\n', 'ascii'),
  // Russian fixed-drive output observed from the same stock query in OEM 866.
  Buffer.from('433a202d2086a5e1e2aaa8a920a4a8e1aa0d0a', 'hex'),
];

function storageKey(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function safeAbsolute(value, platform) {
  if (typeof value !== 'string' || value.length > 1024 || termSafe(value) !== value) return null;
  if (platform === 'win32') {
    const clean = value.replaceAll('/', '\\');
    if (!/^[a-z]:\\[^\\]/i.test(clean)) return null;
    const parts = clean.slice(3).split('\\');
    if (parts.some(part => !part || /[<>:"|?*]|[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) return null;
    return clean;
  }
  if (!value.startsWith('/') || value.split('/').slice(1).some(part => !part || part === '.' || part === '..')) return null;
  return value;
}

function parseRoots(raw, platform) {
  if (!raw || !raw.trim()) return { roots: [], warning: null };
  try {
    if (raw.length > 16000) throw new Error();
    const configured = JSON.parse(raw);
    if (!Array.isArray(configured) || configured.length > LIMITS.roots) throw new Error();
    const labels = new Set();
    const roots = configured.map((entry, i) => {
      if (!entry || Object.keys(entry).length !== 2 || typeof entry.label !== 'string' || !LABEL.test(entry.label) ||
          entry.label.trim() !== entry.label || labels.has(entry.label.toLowerCase())) throw new Error();
      const root = safeAbsolute(entry.path, platform);
      if (!root) throw new Error();
      labels.add(entry.label.toLowerCase());
      return { id: `project-${i + 1}`, label: entry.label, root };
    });
    return { roots, warning: null };
  } catch {
    return { roots: [], warning: 'invalid-config' };
  }
}

function pathKey(value, platform) {
  return platform === 'win32' ? value.toLowerCase() : value;
}

function contains(base, file, sep) {
  return base === file || file.startsWith(base.endsWith(sep) ? base : base + sep);
}

function identity(stat) {
  return stat && typeof stat.dev === 'bigint' && typeof stat.ino === 'bigint' && stat.ino > 0n ? `${stat.dev}:${stat.ino}` : null;
}

function directoryIdentity(stat) {
  return identity(stat) && `${identity(stat)}:${stat.birthtimeNs}`;
}

async function readLinuxMounts(io, check) {
  const file = await check(() => io.open('/proc/self/mountinfo', 'r'));
  try {
    const limit = 256 * 1024;
    const bytes = Buffer.alloc(limit + 1);
    let total = 0;
    while (total <= limit) {
      const { bytesRead } = await check(() => file.read(bytes, total, bytes.length - total, total));
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total > limit) throw new Error('mount inventory too large');
    return bytes.subarray(0, total).toString('utf8').trimEnd().split('\n').map(line => {
      const [before, after] = line.split(' - ');
      const fields = before.split(' ');
      if (!after || fields.length < 6) throw new Error('unreadable mount inventory');
      const mount = fields[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
      return { id: fields[0], mount, type: after.split(' ')[0] };
    }).sort((a, b) => b.mount.length - a.mount.length);
  } finally {
    await file.close();
  }
}

async function fixedWindowsDrives(preferSystemDrive = false, {
  io = fs, execute = execFile, clock = () => performance.now(), systemRoot, onProof,
} = {}) {
  let phase;
  let phaseStarted;
  const proofStarted = onProof ? clock() : null;
  function enter(next) {
    phase = next;
    if (onProof) phaseStarted = clock();
  }
  function record(result) {
    if (!onProof) return;
    const now = clock();
    onProof({ phase, result, elapsedMs: Math.round(now - phaseStarted), totalMs: Math.round(now - proofStarted) });
  }
  function refused(error) {
    if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'output-limit';
    if (error?.killed === true) return 'kill-requested';
    if (Number.isInteger(error?.code)) return 'nonzero-exit';
    const known = ['EACCES', 'EAGAIN', 'EBUSY', 'ENOENT', 'ENOMEM', 'EPERM', 'ETIMEDOUT', 'drive-proof-deadline'];
    return known.includes(error?.code) ? error.code : 'unavailable';
  }
  try {
    const system = WINDOWS_INSTALL_DIRECTORY;
    const { SystemRoot } = process.env;
    enter('system-setting');
    if (pathKey((systemRoot ?? SystemRoot) || '', 'win32') !== pathKey(system, 'win32')) {
      throw new Error('Windows install path unavailable');
    }
    enter('system-directory');
    if (pathKey(await io.realpath(system), 'win32') !== pathKey(system, 'win32')) {
      throw new Error('Windows install path unavailable');
    }
    const deadline = preferSystemDrive ? clock() + WINDOWS_DRIVE_TIMEOUT_MS : null;
    function remaining() {
      if (deadline === null) return WINDOWS_DRIVE_TIMEOUT_MS;
      const ms = Math.floor(deadline - clock());
      if (ms < 1) throw Object.assign(new Error('Windows drive proof deadline expired'), { code: 'drive-proof-deadline' });
      return ms;
    }
    async function trustedExecutable(file) {
      return (await io.lstat(file)).isFile() && pathKey(await io.realpath(file), 'win32') === pathKey(file, 'win32');
    }

    const options = { cwd: system, encoding: 'utf8', windowsHide: true, maxBuffer: 4096 };
    if (preferSystemDrive) {
      // Only a read-only scan whose declared roots and board all use C: can ask
      // for this single-drive proof. Accept one positive reply from the inbox
      // binary, with the same total process budget as the usual enumeration.
      try {
        const fsutil = path.win32.join(system, 'System32', 'fsutil.exe');
        enter('fsutil-executable');
        if (await trustedExecutable(fsutil)) {
          enter('fsutil-budget');
          const timeout = Math.min(FSUTIL_DRIVE_TIMEOUT_MS, remaining());
          enter('fsutil-child');
          const { stdout, stderr } = await execute(fsutil, ['fsinfo', 'drivetype', 'C:'], {
            ...options, encoding: 'buffer', timeout, env: { SystemRoot: system, WINDIR: system },
          });
          enter('fsutil-reply');
          remaining();
          if (Buffer.isBuffer(stdout) && Buffer.isBuffer(stderr) && stderr.length === 0 &&
              FSUTIL_FIXED_DRIVE_REPLIES.some(reply => reply.equals(stdout))) {
            return new Set([WINDOWS_INVENTORY_DRIVE]);
          }
        }
        record('unverified');
      } catch (error) {
        record(refused(error));
      }
    }

    // The .NET drive metadata API runs without a PowerShell module or user profile.
    const shell = path.win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    enter('powershell-executable');
    if (!await trustedExecutable(shell)) {
      throw new Error('Windows drive probe unavailable');
    }
    const command = 'foreach ($d in [System.IO.DriveInfo]::GetDrives()) { if ([int]$d.DriveType -eq 3) { [Console]::WriteLine($d.Name) } }';
    enter('powershell-budget');
    const timeout = remaining();
    enter('powershell-child');
    const { stdout } = await execute(shell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      ...options, timeout,
    });
    enter('powershell-reply');
    remaining();
    const fixed = new Set(stdout.trim().split(/\r?\n/).filter(line => /^[a-z]:\\$/i.test(line)).map(line => line.toLowerCase()));
    record(preferSystemDrive && !fixed.has(WINDOWS_INVENTORY_DRIVE) ? 'required-drive-unreported' : 'fixed-reply');
    return fixed;
  } catch (error) {
    record(refused(error));
    throw error;
  }
}

function capacity(stat) {
  if (typeof stat.bsize !== 'bigint' || stat.bsize <= 0n || typeof stat.blocks !== 'bigint' || typeof stat.bavail !== 'bigint' ||
      stat.blocks < 0n || stat.bavail < 0n || stat.bavail > stat.blocks) return null;
  return { capacityBytes: String(stat.blocks * stat.bsize), availableBytes: String(stat.bavail * stat.bsize) };
}

function categoryFor(parts, platform) {
  const first = pathKey(parts[0], platform);
  if (first === '.git') return 'repository';
  if (first === 'node_modules' || first === 'vendor') return 'dependencies';
  if (['build', 'dist', 'out'].includes(first)) return 'build';
  return 'unclassified';
}

function labelFile(parts) {
  return termSafe(parts.join('/')).replace(/[\u202a-\u202e\u2066-\u2069]/g, '�').slice(0, 180);
}

class EndScan extends Error {}

function createStorageInventory({ boardProject, rootsConfig, platform = process.platform, io = fs,
  localWindows = fixedWindowsDrives, limits: defaultLimits = LIMITS, limitsForScan, refreshMs = REFRESH_MS, onObservation }) {
  const config = parseRoots(rootsConfig, platform);
  const paths = platform === 'win32' ? path.win32 : path.posix;
  let volume = null;
  let volumeWarning = null;
  let latest = null;
  let lastComplete = null;
  let job = null;
  let timer = null;
  let closed = false;

  let admission = null;
  let pendingCapacity = false;
  let lastObservation = null;

  function volumeIdentity(stat, scope) {
    return platform === 'win32' ? `${scope.id}|${identity(stat)}` : identity(stat);
  }

  function directoryKey(stat, scope) {
    return `${volumeIdentity(stat, scope)}:${stat.birthtimeNs}`;
  }

  function projectIdentity(root, admitted) {
    return storageKey([HISTORY_POLICY, platform, pathKey(root, platform),
      admitted.scope.type, admitted.scope.id, admitted.scope.mount || null, directoryKey(admitted.stat, admitted.scope)]);
  }

  // One passive probe of the existing allocation anchor for this board's
  // prospective worker directory. A timed-out OS call keeps its slot until it settles.
  function observeWorkVolume(target) {
    const relative = paths.relative(boardProject, target);
    if (!relative || paths.isAbsolute(relative) || relative.split(paths.sep).includes('..') || closed || pendingCapacity) {
      return Promise.resolve(null);
    }
    pendingCapacity = true;
    const deadline = performance.now() + 3000;
    const check = async operation => {
      if (closed || performance.now() >= deadline) throw new EndScan();
      const result = await operation();
      if (closed || performance.now() >= deadline) throw new EndScan();
      return result;
    };
    let timer;
    const elapsed = new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); timer.unref(); });
    const settled = (async () => {
      try {
        const local = await localScope(check);
        const board = local && await admitRoot(boardProject, local, check, () => {});
        if (!board) return null;
        let anchor = boardProject;
        let stat = board.stat;
        let missing = null;
        for (const part of relative.split(paths.sep)) {
          const child = paths.join(anchor, part);
          if (!local(child)) return null;
          let observed;
          try { observed = await ordinaryDirectory(child, check); } catch (error) {
            if (error.code !== 'ENOENT' || local(child).id !== local(anchor).id) throw error;
            missing = child;
            break;
          }
          if (!observed) return null;
          anchor = child;
          stat = observed;
        }
        let measured;
        try { measured = capacity(await check(() => io.statfs(anchor, { bigint: true }))); } catch (error) {
          if (error instanceof EndScan) throw error;
        }
        if (directoryIdentity(await ordinaryDirectory(anchor, check)) !== directoryIdentity(stat) ||
            directoryIdentity(await ordinaryDirectory(boardProject, check)) !== directoryIdentity(board.stat)) return null;
        if (missing) {
          try { await check(() => io.lstat(missing, { bigint: true })); return null; } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
        const scope = local(anchor);
        return { availableBytes: measured && measured.capacityBytes !== '0' ? measured.availableBytes : null,
          key: storageKey([platform, scope.type, scope.id, scope.mount || null, String(stat.dev)]),
          projectIdentity: projectIdentity(boardProject, board) };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        pendingCapacity = false;
      }
    })();
    return Promise.race([settled, elapsed]);
  }

  function projectUsage(seen) {
    const age = Date.now() - Date.parse(lastObservation?.at);
    if (!seen?.projectIdentity || !lastObservation?.inventory || age < 0 || age > refreshMs * 2) return null;
    return lastObservation.inventory.projects.find(row => row.key === seen.projectIdentity)?.logicalBytes ?? null;
  }

  async function localScope(check, { readOnlyScan = false, onProof } = {}) {
    if (platform === 'linux') {
      const mounts = await readLinuxMounts(io, check);
      return file => {
        const match = mounts.findIndex(mount => contains(mount.mount, file, '/'));
        const row = mounts[match];
        return row && mounts[match + 1]?.mount !== row.mount && LOCAL_LINUX.has(row.type) ? row : null;
      };
    }
    if (platform === 'win32') {
      const systemInventory = readOnlyScan && config.roots.length > 0 &&
        [boardProject, ...config.roots.map(({ root }) => root)]
          .every(root => pathKey(paths.parse(root).root, platform) === WINDOWS_INVENTORY_DRIVE);
      const drives = await check(() => localWindows(systemInventory, { onProof }));
      return file => {
        const drive = paths.parse(file).root.toLowerCase();
        return drives.has(drive) ? { id: drive, type: 'fixed-drive' } : null;
      };
    }
    return null;
  }

  async function ordinaryDirectory(directory, check, expected = directory) {
    const stat = await check(() => io.lstat(directory, { bigint: true }));
    if (!stat.isDirectory() || stat.isSymbolicLink() || !directoryIdentity(stat)) return null;
    const canonical = await check(() => io.realpath(directory));
    if (pathKey(canonical, platform) !== pathKey(expected, platform)) return null;
    return stat;
  }

  async function admitRoot(root, local, check, failed) {
    const scope = local(root);
    if (!scope) { failed('local-scope-unverified'); return null; }
    const ancestors = [];
    for (let dir = root; dir !== paths.dirname(dir); dir = paths.dirname(dir)) ancestors.push(dir);
    let observed;
    for (const dir of (ancestors.length ? ancestors.reverse() : [root])) {
      if (!local(dir)) { failed('local-scope-unverified'); return null; }
      observed = await ordinaryDirectory(dir, check);
      if (!observed) { failed('unsafe-path'); return null; }
    }
    return { scope, stat: observed };
  }

  function checkConfiguredRoots() {
    if (config.warning || closed) return Promise.resolve(false);
    if (!config.roots.length) return Promise.resolve(true);
    if (admission) return admission.result;
    // Do not queue another probe while an OS call from this attempt settles.
    const attempt = {};
    admission = attempt;
    const deadline = performance.now() + 3000;
    const check = async operation => {
      if (closed || performance.now() >= deadline) throw new EndScan();
      const result = await operation();
      if (closed || performance.now() >= deadline) throw new EndScan();
      return result;
    };
    let timer;
    const elapsed = new Promise(resolve => { timer = setTimeout(() => resolve(false), 3000); timer.unref(); });
    const settled = (async () => {
      try {
        const local = await localScope(check);
        if (!local) return false;
        for (const { root } of config.roots) {
          if (!await admitRoot(root, local, check, () => {})) return false;
        }
        return true;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
        admission = null;
      }
    })();
    attempt.result = Promise.race([settled, elapsed]);
    return attempt.result;
  }

  function inConfiguredRoot(file) {
    return config.roots.some(project => contains(pathKey(project.root, platform), pathKey(file, platform), paths.sep));
  }

  function snapshot() {
    return {
      volume, volumeWarning, configured: config.roots.length, configWarning: config.warning,
      active: job ? { state: job.stop ? 'settling' : 'running', startedAt: job.startedAt, stopReason: job.stop } : null,
      latest, lastComplete, refreshMs, staleAfterMs: refreshMs * 2, cleanup: { available: false },
    };
  }

  async function run(current) {
    const { limits } = current;
    const projects = config.roots.map(root => ({ ...root, coverage: 'pending', warnings: {}, volume: null, blocks: false }));
    const files = new Map();
    let entries = 0;
    let fileCount = 0;
    let dirCount = 0;
    let duplicateLinks = 0;
    let unaccountedFiles = 0;
    let measuredVolume = null;
    let measuredVolumeKey = null;
    const warns = new Set();
    // Keep only the bounded proof stages, without paths or subprocess output.
    const driveProof = [];
    const visited = new Map();
    const warn = (project, code) => {
      warns.add(code);
      if (project) project.warnings[code] = (project.warnings[code] || 0) + 1;
    };
    function openBudget() {
      if (!current.stop && performance.now() >= current.deadline) current.stop = 'time-limit';
      if (current.stop) throw new EndScan();
    }
    async function check(operation) {
      openBudget();
      return operation();
    }
    function renderMeasurement() {
      let logical = 0n;
      let managedBlocks = 0n;
      let fullAllocation = projects.some(project => project.coverage === 'measured');
      const perProject = new Map(projects.map(project => [project.id, { logical: 0n, blocks: project.blocks ? 0n : null,
        categories: Object.fromEntries(CATEGORIES.map(name => [name, 0n])), largest: [], files: 0 }]));
      const ordered = Array.from(files.values()).sort((a, b) => a.size < b.size ? 1 : a.size > b.size ? -1 : a.order < b.order ? -1 : 1);
      const largest = [];
      for (const file of ordered) {
        const record = perProject.get(file.project);
        logical += file.size;
        record.logical += file.size;
        record.files += 1;
        record.categories[file.category] += file.size;
        if (file.blocks === null) record.blocks = null;
        else if (record.blocks !== null) record.blocks += file.blocks;
        const row = { project: file.project, name: file.name, category: file.category, logicalBytes: String(file.size), identity: file.identity };
        if (largest.length < limits.largest) largest.push(row);
        if (record.largest.length < limits.largest) record.largest.push(row);
      }
      const publicProjects = projects.map(project => {
        const record = perProject.get(project.id);
        const measured = project.coverage === 'measured';
        if (measured && record.blocks === null) fullAllocation = false;
        else if (measured) managedBlocks += record.blocks;
        return { id: project.id, label: project.label, coverage: project.coverage, coveredBy: project.coveredBy || null,
          warnings: project.warnings, volume: project.volume, logicalBytes: measured ? String(record.logical) : null,
          allocatedBytes: measured && record.blocks !== null ? String(record.blocks) : null, files: measured ? record.files : null,
          categories: measured ? Object.fromEntries(CATEGORIES.map(name => [name, String(record.categories[name])])) : null, largest: record.largest };
      });
      const complete = !current.stop && !warns.size && !config.warning;
      const finishedAt = new Date().toISOString();
      const measured = { state: current.stop === 'cancelled' ? 'cancelled' : complete ? 'complete' : 'partial', complete,
        startedAt: current.startedAt, finishedAt, reason: current.stop, warnings: [...warns], volume: measuredVolume,
        ...(driveProof.length && (warns.has('local-scope-unverified') || current.stop === 'time-limit') ? { driveProof } : {}),
        inventory: publicProjects.some(project => project.coverage === 'measured') ? { logicalBytes: String(logical),
          allocatedBytes: fullAllocation && !unaccountedFiles ? String(managedBlocks) : null,
          distinctFiles: files.size, duplicateLinks, unaccountedFiles, largest } : null,
        projects: publicProjects, observed: { directories: dirCount, fileEntries: fileCount, entries } };
      const keys = new Map(projects.map(project => [project.id, project.historyKey]));
      const observation = { at: finishedAt, complete,
        volume: measuredVolume && measuredVolumeKey ? { ...measuredVolume, key: measuredVolumeKey } : null,
        inventory: complete && measured.inventory && publicProjects.every(project => keys.get(project.id)) ? {
          scope: storageKey([HISTORY_POLICY, [...new Set(keys.values())].sort()]), logicalBytes: measured.inventory.logicalBytes,
          projects: publicProjects.filter(project => project.coverage === 'measured').map(project => ({
            key: keys.get(project.id), label: project.label, logicalBytes: project.logicalBytes, categories: project.categories,
          })),
        } : null,
      };
      return { measured, observation };
    }

    // The kernel SystemRoot alias names the system volume without a drive
    // enumeration process. Use it only for the capacity-only board when the
    // ordinary board directory is on that exact volume. Configured roots and
    // write admission continue to require the fixed-drive proof.
    if (platform === 'win32' && !projects.length && !config.warning &&
        pathKey(paths.parse(boardProject).root, platform) === 'c:\\') {
      try {
        const system = await ordinaryDirectory(WINDOWS_SYSTEM_ROOT, check, WINDOWS_INSTALL_DIRECTORY);
        const board = system && await ordinaryDirectory(boardProject, check);
        if (system && board && system.dev > 0n && board.dev === system.dev) {
          const reading = capacity(await check(() => io.statfs(WINDOWS_SYSTEM_ROOT, { bigint: true })));
          const currentSystem = await ordinaryDirectory(WINDOWS_SYSTEM_ROOT, check, WINDOWS_INSTALL_DIRECTORY);
          const currentBoard = await ordinaryDirectory(boardProject, check);
          openBudget();
          if (reading && reading.capacityBytes !== '0' && directoryIdentity(currentSystem) === directoryIdentity(system) &&
              directoryIdentity(currentBoard) === directoryIdentity(board)) {
            volume = measuredVolume = { ...reading, observedAt: new Date().toISOString() };
            measuredVolumeKey = storageKey([platform, 'fixed-drive', 'c:\\', null, String(board.dev)]);
            volumeWarning = null;
            return renderMeasurement();
          }
        }
      } catch (error) {
        if (error instanceof EndScan) return renderMeasurement();
      }
    }

    let local;
    try {
      local = await localScope(check, { readOnlyScan: true,
        onProof: projects.length ? value => { if (driveProof.length < 2) driveProof.push(value); } : undefined });
    } catch (error) {
      if (error instanceof EndScan) return renderMeasurement();
    }
    if (!local) {
      volumeWarning = 'local-scope-unverified';
      warn(null, volumeWarning);
      for (const project of projects) { project.coverage = 'unavailable'; warn(project, 'local-scope-unverified'); }
      return renderMeasurement();
    }

    function observeDirectory(directory) {
      return ordinaryDirectory(directory, check);
    }

    function admit(project) {
      return admitRoot(project.root, local, check, code => warn(project, code));
    }

    try {
      const admitted = await admit({ root: boardProject, warnings: {} });
      let measured = admitted ? capacity(await check(() => io.statfs(boardProject, { bigint: true }))) : null;
      if (measured && directoryIdentity(await observeDirectory(boardProject)) !== directoryIdentity(admitted.stat)) measured = null;
      openBudget();
      volumeWarning = measured ? null : 'volume-unavailable';
      if (measured) {
        volume = measuredVolume = { ...measured, observedAt: new Date().toISOString() };
        measuredVolumeKey = storageKey([platform, admitted.scope.type, admitted.scope.id, admitted.scope.mount || null, String(admitted.stat.dev)]);
      }
    } catch (error) {
      if (error instanceof EndScan) return renderMeasurement();
      volumeWarning = 'volume-unavailable';
    }
    if (volumeWarning) warn(null, volumeWarning);
    if (!projects.length) return renderMeasurement();

    async function measure(project, admitted) {
      const stack = [{ dir: project.root, parts: [], stat: admitted.stat }];
      async function stillOrdinary(dir, before) {
        const observed = await observeDirectory(dir);
        return observed && directoryIdentity(observed) === directoryIdentity(before);
      }
      while (stack.length) {
        openBudget();
        if (dirCount >= limits.directories) { current.stop = 'directory-limit'; throw new EndScan(); }
        const { dir, parts, stat } = stack.pop();
        try {
          if (!(await stillOrdinary(dir, stat))) { warn(project, 'path-changed'); continue; }
          const key = directoryKey(stat, admitted.scope);
          if (visited.has(key)) { warn(project, 'directory-alias'); continue; }
          const handle = await check(() => io.opendir(dir, { bufferSize: 16 }));
          try {
            if (!(await stillOrdinary(dir, stat))) { warn(project, 'path-changed'); continue; }
            visited.set(key, project);
            dirCount += 1;
            for (;;) {
              if (!(await stillOrdinary(dir, stat))) { warn(project, 'path-changed'); break; }
              const entry = await check(() => handle.read());
              if (!entry) break;
              if (!(await stillOrdinary(dir, stat))) { warn(project, 'path-changed'); break; }
              if (entries >= limits.entries) { current.stop = 'entry-limit'; throw new EndScan(); }
              entries += 1;
              const candidate = paths.join(dir, entry.name);
              if (paths.dirname(candidate) !== dir || paths.basename(candidate) !== entry.name ||
                  !safeAbsolute(candidate, platform) || (platform === 'linux' && entry.name.includes('�')) ||
                  entry.isSymbolicLink()) { warn(project, 'link-skipped'); continue; }
              if (local(candidate)?.id !== admitted.scope.id) { warn(project, 'mount-skipped'); continue; }
              let observed;
              try {
                observed = await check(() => io.lstat(candidate, { bigint: true }));
              } catch (error) {
                if (error instanceof EndScan) throw error;
                warn(project, 'path-unavailable');
                continue;
              }
              if (!(await stillOrdinary(dir, stat))) { warn(project, 'path-changed'); break; }
              if (observed.isSymbolicLink()) { warn(project, 'link-skipped'); continue; }
              if (observed.dev !== admitted.stat.dev) { warn(project, 'mount-skipped'); continue; }
              const childParts = [...parts, entry.name];
              if (observed.isDirectory()) {
                if (childParts.length >= limits.depth || !directoryIdentity(observed)) { warn(project, 'directory-skipped'); continue; }
                stack.push({ dir: candidate, parts: childParts, stat: observed });
                continue;
              }
              if (!observed.isFile() || typeof observed.size !== 'bigint' || observed.size < 0n) { warn(project, 'entry-skipped'); continue; }
              if (fileCount >= limits.files) { current.stop = 'file-limit'; throw new EndScan(); }
              fileCount += 1;
              const native = identity(observed);
              if (!native) { unaccountedFiles += 1; project.blocks = false; warn(project, 'identity-unavailable'); continue; }
              const dedup = volumeIdentity(observed, admitted.scope);
              const order = pathKey(candidate, platform);
              const prev = files.get(dedup);
              if (prev) {
                duplicateLinks += 1;
                if (prev.size !== observed.size) warn(project, 'file-changed');
                if (prev.order <= order) continue;
              }
              const blocks = project.blocks && native && typeof observed.blocks === 'bigint' && observed.blocks >= 0n ? observed.blocks * 512n : null;
              files.set(dedup, { project: project.id, name: labelFile(childParts), order, size: observed.size, blocks,
                category: categoryFor(childParts, platform), identity: native ? { device: String(observed.dev), inode: String(observed.ino) } : null });
            }
          } finally {
            await handle.close();
          }
        } catch (error) {
          if (error instanceof EndScan) throw error;
          warn(project, 'path-unavailable');
        }
      }
    }

    try {
      const ordered = [...projects].sort((a, b) => a.root.length - b.root.length || (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
      for (const project of ordered) {
        openBudget();
        try {
          const admitted = await admit(project);
          if (!admitted) { project.coverage = 'unavailable'; continue; }
          project.historyKey = projectIdentity(project.root, admitted);
          const owner = visited.get(directoryKey(admitted.stat, admitted.scope));
          if (owner) {
            project.coverage = Object.keys(owner.warnings).length ? 'covered-partial' : 'covered';
            project.coveredBy = owner.id;
            if (project.coverage === 'covered-partial') warn(project, 'overlap-incomplete');
            continue;
          }
          project.coverage = 'measured';
          project.blocks = BLOCK_LINUX.has(admitted.scope.type);
          try {
            project.volume = capacity(await check(() => io.statfs(project.root, { bigint: true })));
            if (project.volume && directoryIdentity(await observeDirectory(project.root)) !== directoryIdentity(admitted.stat)) {
              project.volume = null;
              project.coverage = 'unavailable';
              warn(project, 'path-changed');
              continue;
            }
            if (!project.volume) warn(project, 'volume-unavailable');
          } catch (error) {
            if (error instanceof EndScan) throw error;
            warn(project, 'volume-unavailable');
          }
          await measure(project, admitted);
        } catch (error) {
          if (error instanceof EndScan) throw error;
          project.coverage = 'unavailable';
          warn(project, 'path-unavailable');
        }
      }
    } catch (error) {
      if (!(error instanceof EndScan)) throw error;
    }
    return renderMeasurement();
  }

  function refresh() {
    if (closed || job) return false;
    const limits = { ...defaultLimits, ...limitsForScan?.() };
    const current = { startedAt: new Date().toISOString(), deadline: performance.now() + limits.timeMs, stop: null, limits };
    job = current;
    const budget = setTimeout(() => { if (!current.stop) current.stop = 'time-limit'; }, limits.timeMs);
    budget.unref();
    setImmediate(async () => {
      try {
        const { measured, observation } = await run(current);
        latest = measured;
        lastObservation = observation;
        if (measured.complete) lastComplete = measured;
        if (onObservation && !closed) {
          // History is an observer. Its refusal must not make a valid scan unavailable.
          try { onObservation(observation); } catch { /* observer failure stays separate */ }
        }
      } catch {
        lastObservation = null;
        latest = { state: 'partial', complete: false, startedAt: current.startedAt, finishedAt: new Date().toISOString(),
          reason: 'inspection-unavailable', warnings: ['inspection-unavailable'], inventory: null, projects: [] };
        if (onObservation && !closed) {
          try { onObservation({ at: latest.finishedAt, complete: false, volume: null, inventory: null }); } catch { /* observer failure stays separate */ }
        }
      } finally {
        clearTimeout(budget);
        job = null;
      }
    });
    return true;
  }

  function cancel() {
    if (!job || job.stop) return false;
    job.stop = 'cancelled';
    return true;
  }

  function start() {
    if (closed || timer) return;
    refresh();
    timer = setInterval(refresh, refreshMs);
    timer.unref();
  }

  function stop() {
    closed = true;
    clearInterval(timer);
    cancel();
  }

  return { snapshot, refresh, cancel, start, stop, inConfiguredRoot, configuredRoots: () => config.roots.map(row => row.root),
    policyScopes: () => config.roots, checkConfiguredRoots, observeWorkVolume, projectUsage };
}

module.exports = { createStorageInventory, fixedWindowsDrives, LIMITS };
