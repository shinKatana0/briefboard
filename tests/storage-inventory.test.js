'use strict';

require('./helpers/env.js');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createStorageInventory, fixedWindowsDrives, LIMITS } = require('../server/storage-inventory');
const { tempDir } = require('./helpers/tmp.js');
const { waitFor } = require('./helpers/wait.js');

const localPlatform = ['linux', 'win32'].includes(process.platform);
const needsSupportedFilesystem = { skip: localPlatform ? false : 'recursive inventory needs Linux mount metadata or Windows fixed drives' };

async function fixture(t, entries, input = {}) {
  const base = await fs.realpath(tempDir('briefboard-storage-'));
  const options = { boardProject: base, ...input };
  if (process.platform === 'win32') options.localWindows = async () => new Set([path.parse(base).root.toLowerCase()]);
  const roots = typeof entries === 'function' ? await entries(base) : entries;
  const service = createStorageInventory({ rootsConfig: JSON.stringify(roots), ...options });
  t.after(() => service.stop());
  return { service, base };
}

async function measured(service) {
  return waitFor(() => {
    const snapshot = service.snapshot();
    return !snapshot.active && snapshot.latest && snapshot;
  }, undefined, 'the storage job to settle');
}

const configured = (label, folder) => ({ label, path: folder });
const changeStat = (stat, fields) => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, fields);

it('completes a declared fixture with opted-in per-job caps and keeps the lower count partial witness', needsSupportedFilesystem, async t => {
  let limits = null;
  const { service } = await fixture(t, async base => {
    const root = path.join(base, 'declared');
    await fs.mkdir(root);
    for (let group = 0; group < 4; group++) {
      const packageDir = path.join(root, `package-${group}`);
      await fs.mkdir(packageDir);
      for (let row = 0; row < 30; row++) {
        const directory = path.join(packageDir, `build-${row}`);
        await fs.mkdir(directory);
        await fs.writeFile(path.join(directory, 'result.txt'), 'content');
      }
    }
    await fs.writeFile(path.join(base, 'outside.txt'), 'outside the declared inventory');
    return [configured('Declared', root)];
  }, { limits: { ...LIMITS, directories: 100 }, limitsForScan: () => limits });
  assert.equal(service.refresh(), true);
  const first = await measured(service);
  assert.equal(first.latest.complete, false);
  assert.equal(first.latest.reason, 'directory-limit');
  assert.equal(first.latest.observed.directories, 100);
  limits = { directories: 150 };
  assert.equal(service.refresh(), true);
  assert.equal(service.refresh(), false);
  limits = { directories: 1 };
  const larger = await measured(service);
  assert.equal(larger.latest.complete, true);
  assert.equal(larger.latest.observed.directories, 125);
  assert.equal(larger.latest.inventory.distinctFiles, 120);
  assert.equal(larger.latest.inventory.logicalBytes, String(120 * 7));
  assert.doesNotMatch(JSON.stringify(larger.latest), /outside\.txt/);
  t.diagnostic(JSON.stringify({ default: first.latest.observed, expanded: larger.latest.observed,
    durationMs: Date.parse(larger.latest.finishedAt) - Date.parse(larger.latest.startedAt) }));
});

it('probes the ordinary intended work anchor without scanning and rejects a redirected worker path', needsSupportedFilesystem, async t => {
  const scanned = [];
  let mountRows;
  const { service, base } = await fixture(t, async project => {
    const parent = path.join(project, '.briefboard', 'worktrees');
    await fs.mkdir(parent, { recursive: true });
    await fs.mkdir(path.join(project, 'unrelated'));
    await fs.symlink(path.join(project, 'unrelated'), path.join(parent, 'T-0002'), process.platform === 'win32' ? 'junction' : 'dir');
    mountRows = Buffer.from(`1 0 8:1 / / rw - ext4 local rw\n2 1 8:2 / ${parent} rw - ext4 nested rw\n`);
    return [];
  }, { io: { ...fs,
    async open(file) {
      assert.equal(file, '/proc/self/mountinfo');
      return { read: async (bytes, offset, length, position) =>
        ({ bytesRead: mountRows.copy(bytes, offset, position, Math.min(mountRows.length, position + length)) }), async close() {} };
    },
    opendir: () => assert.fail('Admission cannot enumerate folders'),
    async statfs(folder) {
      scanned.push(folder);
      return { bsize: 4096n, blocks: 500n, bavail: folder.endsWith('worktrees') ? 81n : 400n };
    },
  } });
  assert.deepEqual(scanned, []);
  const parent = path.join(base, '.briefboard', 'worktrees');
  const observed = await service.observeWorkVolume(path.join(parent, 'T-0001'));
  assert.equal(observed.availableBytes, String(81n * 4096n));
  assert.equal(await service.observeWorkVolume(path.join(parent, 'T-0002')), null);
  assert.equal(await service.observeWorkVolume(path.join(path.dirname(base), 'outside')), null);
  assert.deepEqual(scanned, [parent]);
  assert.equal(service.snapshot().latest, null);
});

it('measures capacity without opening a directory and retains only a cached GET projection', needsSupportedFilesystem, async (t) => {
  let volumeReads = 0;
  const huge = 9007199254740995n;
  const { service } = await fixture(t, [], { io: { ...fs,
    statfs: async () => { volumeReads += 1; return { bsize: 4096n, blocks: huge, bavail: huge - 1n }; },
    opendir: () => assert.fail('default scans are forbidden'),
  } });
  assert.equal(service.snapshot().volume, null);
  assert.equal(volumeReads, 0);
  service.start();
  const data = await measured(service);
  assert.equal(volumeReads, 1);
  assert.equal(data.volume.capacityBytes, String(huge * 4096n));
  assert.equal(data.volume.availableBytes, String((huge - 1n) * 4096n));
  assert.equal(data.lastComplete.volume.observedAt, data.volume.observedAt);
  assert.equal(data.configured, 0);
  assert.equal(data.latest.inventory, null);
  assert.deepEqual(data.cleanup, { available: false });
  assert.doesNotThrow(() => JSON.stringify(data));
  assert.equal(service.snapshot().latest, data.latest);
  assert.equal(volumeReads, 1);
});

it('gives the private history observer order-independent root identities and refuses incomplete inventory', needsSupportedFilesystem, async (t) => {
  const base = await fs.realpath(tempDir('briefboard-storage-history-scope-'));
  const first = path.join(base, 'first');
  const second = path.join(base, 'second');
  await fs.mkdir(first);
  await fs.mkdir(second);
  await fs.writeFile(path.join(first, 'result'), 'earlier');
  await fs.writeFile(path.join(second, 'result'), 'later');
  const localWindows = async () => new Set([path.parse(base).root.toLowerCase()]);
  async function capture(roots) {
    let sample;
    const service = createStorageInventory({ boardProject: base, localWindows, rootsConfig: JSON.stringify(roots),
      onObservation: observation => { sample = observation; } });
    t.after(() => service.stop());
    service.refresh();
    const result = await measured(service);
    return { result, sample };
  }
  const a = configured('First', first);
  const b = configured('Second', second);
  const initial = await capture([a, b]);
  const reordered = await capture([b, configured('Renamed', first)]);
  assert.equal(initial.result.latest.projects[0].label, 'First');
  assert.equal(reordered.result.latest.projects[0].label, 'Second');
  assert.equal(initial.sample.inventory.scope, reordered.sample.inventory.scope);
  assert.equal(initial.sample.volume.key, reordered.sample.volume.key);
  assert.equal(initial.sample.inventory.projects[0].key, reordered.sample.inventory.projects[1].key);
  assert.ok(!JSON.stringify(initial.result).includes(initial.sample.inventory.scope));
  assert.ok(!JSON.stringify(initial.result).includes(initial.sample.volume.key));
  const missing = await capture([a, b, configured('Missing', path.join(base, 'missing'))]);
  assert.equal(missing.sample.inventory, null);
  assert.equal(missing.sample.volume.key, initial.sample.volume.key);
  const smaller = await capture([a]);
  assert.notEqual(smaller.sample.inventory.scope, initial.sample.inventory.scope);
});

it('deduplicates observed hard links and covers exact admitted overlapping roots only once', needsSupportedFilesystem, async (t) => {
  let expectedInode;
  const huge = 18014398509481995n;
  const { service, base } = await fixture(t, async (temp) => {
    const root = path.join(temp, 'project');
    await fs.mkdir(path.join(root, 'dist'), { recursive: true });
    await fs.writeFile(path.join(root, 'dist', 'large.bin'), 'fake');
    await fs.link(path.join(root, 'dist', 'large.bin'), path.join(root, 'hard.alias'));
    await fs.writeFile(path.join(root, 'other.txt'), 'hello');
    return [configured('Duplicate', root), configured('Nested', path.join(root, 'dist')), configured('Other label', root)];
  }, { io: { ...fs, async lstat(file, options) {
    const stat = await fs.lstat(file, options);
    if (file.endsWith('large.bin') || file.endsWith('hard.alias')) {
      expectedInode = String(huge + 2n);
      return changeStat(stat, { size: huge, ino: huge + 2n });
    }
    return stat;
  } } });
  assert.equal(service.refresh(), true);
  assert.equal(service.refresh(), false);
  const data = await measured(service);
  assert.equal(data.latest.state, 'complete');
  assert.equal(data.latest.inventory.logicalBytes, String(huge + 5n));
  assert.equal(data.latest.inventory.distinctFiles, 2);
  assert.equal(data.latest.inventory.duplicateLinks, 1);
  assert.equal(data.latest.inventory.largest[0].identity.inode, expectedInode);
  assert.equal(data.latest.inventory.largest[0].name, 'dist/large.bin');
  assert.equal(data.latest.projects[0].categories.build, String(huge));
  assert.deepEqual(data.latest.projects.map(project => project.coverage), ['measured', 'covered', 'covered']);
  assert.equal(data.latest.projects[1].coveredBy, data.latest.projects[0].id);
  if (process.platform === 'win32') assert.equal(data.latest.inventory.allocatedBytes, null);
  assert.ok(!JSON.stringify(data).includes(base));
});

it('keeps mount coverage explicit and never opens a remote subtree or volume',
  { skip: process.platform !== 'linux' && 'exercises Linux mount identities' }, async (t) => {
    let mountRows;
    const accessed = [];
    const { service } = await fixture(t, async (base) => {
      const local = path.join(base, 'local');
      const nested = path.join(local, 'nested');
      const remote = path.join(local, 'remote');
      for (const folder of [nested, remote]) await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(local, 'report'), 'one');
      await fs.writeFile(path.join(nested, 'result'), 'two');
      await fs.writeFile(path.join(remote, 'exclude.dat'), 'private remote');
      mountRows = Buffer.from(`1 0 8:1 / / rw - ext4 local rw\n2 1 8:2 / ${nested} rw - ext4 nested rw\n3 1 0:2 / ${remote} rw - nfs remote rw\n`);
      return [configured('Local', local), configured('Nested mount', nested), configured('Remote', remote)];
    }, { io: { ...fs,
      async open(file) {
        assert.equal(file, '/proc/self/mountinfo');
        return { read: async (bytes, offset, length, position) =>
          ({ bytesRead: mountRows.copy(bytes, offset, position, Math.min(mountRows.length, position + length)) }), async close() {} };
      },
      async opendir(folder, options) { accessed.push(folder); return fs.opendir(folder, options); },
      async statfs(folder) { accessed.push(folder); return { bsize: 4096n, blocks: 100n, bavail: 50n }; },
      async lstat(file, options) {
        accessed.push(file);
        const stat = await fs.lstat(file, options);
        return stat.isFile() ? changeStat(stat, { blocks: 3n }) : stat;
      },
    } });
    service.refresh();
    const result = await measured(service);
    assert.deepEqual(result.latest.projects.map(project => project.coverage), ['measured', 'measured', 'unavailable']);
    assert.equal(result.latest.inventory.logicalBytes, '6');
    assert.equal(result.latest.inventory.allocatedBytes, '3072');
    assert.ok(!accessed.some(file => file.includes('/remote')));
    assert.ok(result.latest.warnings.includes('mount-skipped'));
  });

it('never reads board capacity or directory entries on an unverified Windows drive', async (t) => {
  const service = createStorageInventory({ boardProject: 'Q:\\board', rootsConfig: JSON.stringify([configured('Unverified', 'Q:\\saved')]),
    platform: 'win32', localWindows: async () => new Set(['c:\\']),
    io: { statfs: () => assert.fail('unverified volume queried'), lstat: () => assert.fail('unverified path queried') } });
  t.after(() => service.stop());
  service.refresh();
  const result = await measured(service);
  assert.equal(result.volume, null);
  assert.equal(result.latest.projects[0].coverage, 'unavailable');
  assert.ok(result.latest.warnings.includes('local-scope-unverified'));
});

it('accepts only the exact native fixed-drive reply and bounds the original fallback', async () => {
  const systemRoot = 'C:\\Windows';
  const native = path.win32.join(systemRoot, 'System32', 'fsutil.exe');
  const shell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const empty = Buffer.alloc(0);
  const english = Buffer.from('C: - Fixed Drive\r\n', 'ascii');
  const russian = Buffer.from('433a202d2086a5e1e2aaa8a920a4a8e1aa0d0a', 'hex');
  const fixtures = [
    [english, empty, true],
    [Buffer.from('C: - Fixed Drive\n', 'ascii'), empty, true],
    [russian, empty, true],
    [Buffer.from('C: - Remote Drive\r\n', 'ascii'), empty, false],
    [Buffer.from('C: - Фиксированный диск\r\n'), empty, false],
    [Buffer.from('433a5c202d2086a5e1e2aaa8a920a4a8e1aa0d0a', 'hex'), empty, false],
    [Buffer.concat([russian, Buffer.from('disallowed extra output\r\n')]), empty, false],
    [english, Buffer.from('unverified'), false],
    ['C: - Fixed Drive\r\n', '', false],
  ];
  for (const [stdout, stderr, verified] of fixtures) {
    let now = 0;
    const calls = [];
    const drives = await fixedWindowsDrives(true, {
      systemRoot, clock: () => now,
      io: { realpath: async file => file, lstat: async () => ({ isFile: () => true }) },
      async execute(file, args, options) {
        calls.push({ file, args, timeout: options.timeout, encoding: options.encoding });
        if (file === native) {
          now += 100;
          return { stdout, stderr };
        }
        return { stdout: 'D:\\\r\n' };
      },
    });
    assert.deepEqual(calls[0], { file: native, args: ['fsinfo', 'drivetype', 'C:'], timeout: 750, encoding: 'buffer' });
    assert.deepEqual([...drives], verified ? ['c:\\'] : ['d:\\']);
    if (verified) assert.equal(calls.length, 1);
    else assert.deepEqual(calls.slice(1).map(({ file, timeout }) => [file, timeout]), [[shell, 2400]]);
  }
});

it('does not execute a redirected native drive verifier', async () => {
  const systemRoot = 'C:\\Windows';
  const files = [];
  const drives = await fixedWindowsDrives(true, {
    systemRoot,
    io: {
      realpath: async file => file.endsWith('\\fsutil.exe') ? 'C:\\unknown.exe' : file,
      lstat: async () => ({ isFile: () => true }),
    },
    async execute(file) { files.push(path.win32.basename(file)); return { stdout: 'D:\\\r\n' }; },
  });
  assert.deepEqual(files, ['powershell.exe']);
  assert.deepEqual([...drives], ['d:\\']);
});

it('requests the single-drive proof only for an all-C read-only configured scan', async t => {
  const boardProject = 'C:\\board';
  for (const root of ['C:\\output', 'D:\\output']) {
    const calls = [];
    const service = createStorageInventory({ boardProject, platform: 'win32',
      rootsConfig: JSON.stringify([configured('Output', root)]),
      localWindows: async preference => { calls.push(preference); return new Set(); },
      io: { lstat: () => assert.fail('unverified paths must stay closed') },
    });
    t.after(() => service.stop());
    assert.equal(await service.checkConfiguredRoots(), false);
    assert.equal(await service.observeWorkVolume('C:\\board\\.briefboard\\worktrees\\T-0001'), null);
    service.refresh();
    const result = await measured(service);
    assert.equal(result.latest.projects[0].coverage, 'unavailable');
    assert.deepEqual(calls, [false, false, root.startsWith('C:')]);
  }
});

it('reports bounded phase evidence for a failed configured Windows scan while leaving it closed', async t => {
  let now = 0;
  const service = createStorageInventory({
    platform: 'win32', boardProject: 'C:\\board',
    rootsConfig: JSON.stringify([configured('Output', 'C:\\output')]),
    io: { lstat: () => assert.fail('a failed proof must not open the configured tree') },
    localWindows: (preferSystemDrive, { onProof }) => fixedWindowsDrives(preferSystemDrive, {
      onProof, clock: () => now, systemRoot: 'C:\\Windows',
      io: { realpath: async file => file, lstat: async () => ({ isFile: () => true }) },
      async execute(file) {
        if (path.win32.basename(file) === 'fsutil.exe') {
          now += 750;
          throw Object.assign(Error('private-fsutil-error'), { killed: true });
        }
        now += 400;
        throw Object.assign(Error('private-powershell-error'), { code: 'EPERM' });
      },
    }),
  });
  t.after(() => service.stop());
  service.refresh();
  const result = await measured(service);
  assert.equal(result.volumeWarning, 'local-scope-unverified');
  assert.equal(result.latest.inventory, null);
  assert.deepEqual(result.latest.driveProof, [
    { phase: 'fsutil-child', result: 'kill-requested', elapsedMs: 750, totalMs: 750 },
    { phase: 'powershell-child', result: 'EPERM', elapsedMs: 400, totalMs: 1150 },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private-fsutil-error|private-powershell-error|C:\\/);
});

it('reads only the verified Windows system anchor for capacity without configured folders', async (t) => {
  const system = '\\\\?\\GLOBALROOT\\SystemRoot';
  const boardProject = 'C:\\board';
  const volumes = [];
  let probes = 0;
  const service = createStorageInventory({ boardProject, platform: 'win32',
    localWindows: async () => { probes++; return new Set(); },
    io: {
      async lstat(file) {
        assert.ok(file === system || file === boardProject);
        return { dev: 3n, ino: file === system ? 4n : 5n, birthtimeNs: 1n,
          isDirectory: () => true, isSymbolicLink: () => false };
      },
      async realpath(file) { return file === system ? 'C:\\Windows' : file; },
      async statfs(file) {
        volumes.push(file);
        return { bsize: 4096n, blocks: 512n, bavail: 128n };
      },
      opendir: () => assert.fail('capacity must not enumerate folders'),
    },
  });
  t.after(() => service.stop());
  service.refresh();
  const data = await measured(service);
  assert.equal(data.volume.capacityBytes, String(512n * 4096n));
  assert.equal(data.volume.availableBytes, String(128n * 4096n));
  assert.deepEqual(volumes, [system]);
  assert.equal(probes, 0);
  assert.equal(data.latest.inventory, null);
});

it('does not accept a changing Windows system anchor or apply the shortcut to configured storage', async (t) => {
  const system = '\\\\?\\GLOBALROOT\\SystemRoot';
  const boardProject = 'C:\\board';
  let systemReads = 0;
  let volumeReads = 0;
  let probes = 0;
  const io = {
    async lstat(file) {
      return { dev: 3n, ino: file === system ? BigInt(++systemReads) : 9n, birthtimeNs: 1n,
        isDirectory: () => true, isSymbolicLink: () => false };
    },
    async realpath(file) { return file === system ? 'C:\\Windows' : file; },
    async statfs(file) {
      assert.equal(file, system);
      volumeReads++;
      return { bsize: 4096n, blocks: 512n, bavail: 128n };
    },
  };
  const options = { boardProject, platform: 'win32', io, localWindows: async () => { probes++; return new Set(); } };
  const capacityOnly = createStorageInventory(options);
  const configuredScan = createStorageInventory({ ...options, rootsConfig: JSON.stringify([configured('Output', 'C:\\output')]) });
  t.after(() => { capacityOnly.stop(); configuredScan.stop(); });
  capacityOnly.refresh();
  assert.equal((await measured(capacityOnly)).volume, null);
  assert.equal(volumeReads, 1);
  configuredScan.refresh();
  const result = await measured(configuredScan);
  assert.equal(result.volume, null);
  assert.equal(result.latest.projects[0].coverage, 'unavailable');
  assert.equal(await configuredScan.checkConfiguredRoots(), false);
  assert.equal(volumeReads, 1);
  assert.equal(probes, 3);
});

it('refuses unsafe configuration as a whole and omits linked paths and unavailable identities', needsSupportedFilesystem, async (t) => {
  const invalid = await fixture(t, [configured('Bad', '../outside')]);
  invalid.service.refresh();
  const refusal = await measured(invalid.service);
  assert.equal(refusal.configWarning, 'invalid-config');
  assert.equal(refusal.latest.inventory, null);
  const traversal = await fixture(t, base => [configured('Bad', `${base}${path.sep}..${path.sep}secret`)]);
  assert.equal(traversal.service.snapshot().configWarning, 'invalid-config');
  const hostile = await fixture(t, base => [configured('<img onerror=1>', base)]);
  assert.equal(hostile.service.snapshot().configWarning, 'invalid-config');

  let unexpectedReads = 0;
  const { service } = await fixture(t, async (base) => {
    const root = path.join(base, 'project');
    const outside = path.join(base, 'outside');
    await fs.mkdir(root);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'outside-private-content.txt'), 'must never be measured');
    await fs.writeFile(path.join(root, 'unknown.txt'), 'unknown identity');
    await fs.symlink(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    return [configured('Project', root), configured('Alias', path.join(root, 'linked'))];
  }, { io: { ...fs, async lstat(file, options) {
    if (file.endsWith('outside-private-content.txt')) unexpectedReads += 1;
    const stat = await fs.lstat(file, options);
    return file.endsWith('unknown.txt') ? changeStat(stat, { ino: 0n }) : stat;
  } } });
  service.refresh();
  const data = await measured(service);
  assert.equal(data.latest.state, 'partial');
  assert.equal(data.latest.inventory.logicalBytes, '0');
  assert.equal(data.latest.inventory.unaccountedFiles, 1);
  assert.equal(data.latest.projects[1].coverage, 'unavailable');
  for (const reason of ['link-skipped', 'identity-unavailable', 'unsafe-path']) assert.ok(data.latest.warnings.includes(reason), reason);
  assert.equal(unexpectedReads, 0);
  assert.doesNotMatch(JSON.stringify(data), /outside-private-content/);
});

it('records a changed directory, drops its in-flight file, and does not certify partial overlap', needsSupportedFilesystem, async (t) => {
  let changed = false;
  const { service } = await fixture(t, async (base) => {
    const root = path.join(base, 'project');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'moved.txt'), 'do not retain the raced row');
    return [configured('Primary', root), configured('Duplicate', root)];
  }, { io: { ...fs, async lstat(file, opts) {
    const stat = await fs.lstat(file, opts);
    if (file.endsWith('moved.txt')) changed = true;
    return changed && file.endsWith('project') ? changeStat(stat, { ino: stat.ino + 1n }) : stat;
  } }, limits: { ...LIMITS, files: 1, directories: 1 } });
  service.refresh();
  const data = await measured(service);
  assert.ok(data.latest.warnings.includes('path-changed'));
  assert.ok(!data.latest.projects.some(project => project.coverage === 'covered'));
  assert.doesNotMatch(JSON.stringify(data), /moved\.txt/);
  assert.equal(data.latest.inventory?.logicalBytes, '0');
  assert.equal(data.lastComplete, null);
});

it('marks inaccessible files and volume errors partial and enforces the entry budget', needsSupportedFilesystem, async (t) => {
  const { service } = await fixture(t, async (base) => {
    const root = path.join(base, 'measured');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'unreadable'), 'one');
    await fs.writeFile(path.join(root, 'ordinary'), 'two');
    await fs.writeFile(path.join(root, 'third'), 'three');
    return [configured('Project', root)];
  }, { io: { ...fs,
    statfs: async () => { throw Error('private path marker'); },
    lstat: (file, opts) => file.endsWith('unreadable') ? Promise.reject(Error('private read marker')) : fs.lstat(file, opts),
  }, limits: { ...LIMITS, entries: 2 } });
  service.refresh();
  const data = await measured(service);
  assert.equal(data.volume, null);
  assert.equal(data.volumeWarning, 'volume-unavailable');
  assert.equal(data.latest.state, 'partial');
  assert.equal(data.latest.reason, 'entry-limit');
  assert.equal(data.latest.observed.entries, 2);
  assert.doesNotMatch(JSON.stringify(data), /private (?:path|read) marker/);
});

it('can cancel at an outstanding async read while keeping the prior complete snapshot', needsSupportedFilesystem, async (t) => {
  let block = false;
  let entered = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  const { service } = await fixture(t, async (base) => {
    await fs.writeFile(path.join(base, 'input.txt'), 'input');
    return [configured('Fixture', base)];
  }, { io: { ...fs, async opendir(dir, opts) {
    if (block) { entered = true; await gate; }
    return fs.opendir(dir, opts);
  } } });
  service.refresh();
  const first = await measured(service);
  assert.equal(first.latest.inventory.logicalBytes, '5');
  block = true;
  service.refresh();
  await waitFor(() => entered, undefined, 'the pending test read to start');
  assert.equal(service.snapshot().active.state, 'running');
  assert.equal(service.cancel(), true);
  assert.equal(service.cancel(), false);
  assert.equal(service.refresh(), false);
  assert.equal(service.snapshot().active.state, 'settling');
  assert.equal(service.snapshot().lastComplete, first.lastComplete);
  release();
  const next = await measured(service);
  assert.equal(next.latest.state, 'cancelled');
  assert.equal(next.lastComplete, first.lastComplete);
});

it('refreshes the cache on its own interval without a browser request', needsSupportedFilesystem, async (t) => {
  let times = 0;
  const { service } = await fixture(t, [], { io: { ...fs, async statfs() {
    times += 1;
    return { bsize: 4096n, blocks: 100n, bavail: BigInt(50 - Math.min(49, times)) };
  } }, refreshMs: 35 });
  service.start();
  const first = await measured(service);
  await waitFor(() => service.snapshot().volume?.observedAt !== first.volume.observedAt, undefined, 'a scheduled storage observation');
  assert.ok(times >= 2);
});
