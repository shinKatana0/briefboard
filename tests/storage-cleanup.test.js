'use strict';

require('./helpers/env.js');
const fs = require('node:fs');
const path = require('node:path');
const { finished } = require('node:stream/promises');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const { createStorageCleanup, TOKEN } = require('../server/storage-cleanup');
const { OrdinarySessionLog, ordinaryLogPath } = require('../server/ordinary-session-log');
const { inspectWindowsCleanupAuthority } = require('../server/windows-cleanup-authority');
const { createSessionRunner } = require('../server/sessions');
const { createStorageInventory } = require('../server/storage-inventory');
const { tempDir } = require('./helpers/tmp.js');
const { waitFor } = require('./helpers/wait.js');
const { fetch } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { readJson } = require('./helpers/response.js');

const DAY = 24 * 60 * 60 * 1000;
const TASK = 'T-0001';
const compatible = process.platform === 'linux' || process.platform === 'win32';

async function fixture(t, overrides = {}, allowMissingRoot = false) {
  const sandbox = fs.realpathSync.native(tempDir('briefboard-cleanup-'));
  const home = path.join(sandbox, 'owner');
  const project = path.join(sandbox, 'project');
  for (const dir of [home, project]) fs.mkdirSync(dir, { mode: 0o700 });
  let clock = Date.now() + 10 * DAY;
  const settings = {
    project, home, enabled: true, now: () => clock,
    getWindowsAuthority: async () => true,
    logger: { warn: () => {} },
    ...overrides,
  };
  const cleanup = createStorageCleanup(settings);
  t.after(() => cleanup.stop());
  const root = await cleanup.prepareCaptureRoot();
  if (!allowMissingRoot) assert.ok(root);
  return { cleanup, settings, root, sandbox, project, home, advance: days => { clock += days * DAY; } };
}

function capture(root, cleanup, t, taskId = TASK) {
  const dir = ordinaryLogPath(root, taskId);
  const now = new Date().toISOString();
  const writer = new OrdinarySessionLog(dir, { startedAt: now, segmentBytes: 8, onSettled: cleanup.settled });
  t.after(() => writer.destroy());
  return { dir, writer };
}

async function complete(run, content = 'first---second', success = true) {
  run.writer.success = success;
  run.writer.end(content);
  await finished(run.writer);
  return run.dir;
}

function currentState(root) {
  return JSON.parse(fs.readFileSync(path.join(root, '..', 'state.json'), 'utf8'));
}

async function startCleanupBoard(t, project, home, env = {}) {
  const backlog = path.join(project, 'doc', 'backlog.md');
  fs.mkdirSync(path.dirname(backlog), { recursive: true });
  fs.writeFileSync(backlog, '# Backlog\n');
  const server = await startBoard(project, { BRIEFBOARD_HOME: home, BRIEFBOARD_MANAGED_DISPOSABLE: '1', ...env });
  t.after(() => server.stop());
  return server;
}

function postCleanup(server, action, body, headers = {}) {
  return fetch(server.baseUrl + '/api/storage/cleanup/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
}

it('registers real ordinary session output, keeps the active run, and removes only the approved settled segments',
  { skip: !compatible }, async t => {
    const { cleanup, project, root } = await fixture(t);
    const command = `"${process.execPath}" -e "const fs = require('node:fs'); process.stdout.write('real briefing\\n'); const end = Date.now() + 30000; const poll = setInterval(() => { if (fs.existsSync('finish')) { clearInterval(poll); } else if (Date.now() >= end) process.exit(1); }, 25);"`;
    const runner = createSessionRunner({
      project, command, ordinaryOutput: 'briefing', managedOrdinaryLogs: cleanup, ordinarySegmentBytes: 128,
    });
    t.after(() => runner.shutdown());
    const start = await runner.startSession(TASK);
    assert.equal(start.started, true);
    assert.equal(path.dirname(start.logPath), root);
    await waitFor(() => runner.readLogTail(TASK).text?.includes('real briefing'), undefined, 'actual managed writer');
    assert.deepEqual(cleanup.preview().plan.candidates, []);
    assert.equal(currentState(root).policy.automatic, false);
    fs.writeFileSync(path.join(project, 'finish'), '');
    await waitFor(() => currentState(root).records.length === 1, undefined, 'direct successful enrollment');
    const log = runner.readLogTail(TASK);
    assert.equal(log.ok, true);
    assert.match(log.text, /real briefing/);
    const eligibility = cleanup.preview().plan;
    assert.match(eligibility.id, TOKEN);
    assert.equal(eligibility.candidates.length, 1);
    assert.equal(eligibility.physicalBytes, null);
    const files = fs.readdirSync(start.logPath).filter(name => name !== 'capture.json');
    assert.deepEqual(eligibility.candidates[0].files.map(file => file.name), files);
    const bytes = files.reduce((sum, file) => sum + fs.statSync(path.join(start.logPath, file)).size, 0);
    assert.equal(eligibility.logicalBytes, String(bytes));
    assert.equal(await cleanup.execute('0'.repeat(32)), false);
    assert.equal(await cleanup.execute(eligibility.id), true);
    assert.deepEqual(fs.readdirSync(start.logPath), ['capture.json']);
    assert.equal(cleanup.view().history[0].logicalBytes, String(bytes));
    assert.equal(cleanup.view().history[0].result, 'removed');
    assert.equal(await cleanup.execute(eligibility.id), false);
  });

it('holds changed, hard-linked, mixed and redirected captures through execution-time revalidation',
  { skip: !compatible }, async t => {
    const { cleanup, root, sandbox } = await fixture(t);
    const edited = await complete(capture(root, cleanup, t, 'T-0001'));
    const linked = await complete(capture(root, cleanup, t, 'T-0002'));
    const mixed = await complete(capture(root, cleanup, t, 'T-0003'));
    const redirected = await complete(capture(root, cleanup, t, 'T-0004'));
    const plan = cleanup.preview().plan;
    assert.equal(plan.candidates.length, 4);
    fs.writeFileSync(path.join(edited, 'segment-1.log'), 'edited--');
    fs.utimesSync(path.join(edited, 'segment-1.log'), new Date(1000000010), new Date(1000000010));
    const external = path.join(sandbox, 'extra-hard-link');
    fs.linkSync(path.join(linked, 'segment-1.log'), external);
    fs.writeFileSync(path.join(mixed, 'unexpected.txt'), 'keep the unrelated file');
    const original = redirected + '-preserved';
    fs.renameSync(redirected, original);
    const foreign = path.join(sandbox, 'foreign');
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, 'segment-1.log'), 'no access');
    fs.symlinkSync(foreign, redirected, 'junction');
    assert.equal(await cleanup.execute(plan.id), true);
    const outcomes = cleanup.view().history;
    assert.equal(outcomes.length, 4);
    assert.ok(outcomes.every(row => row.result === 'skipped' && row.logicalBytes === '0'));
    assert.equal(fs.readFileSync(path.join(edited, 'segment-1.log'), 'utf8'), 'edited--');
    assert.equal(fs.readFileSync(external, 'utf8'), 'first---');
    assert.equal(fs.readFileSync(path.join(mixed, 'unexpected.txt'), 'utf8'), 'keep the unrelated file');
    assert.equal(fs.readFileSync(path.join(original, 'segment-1.log'), 'utf8'), 'first---');
    assert.equal(fs.readFileSync(path.join(foreign, 'segment-1.log'), 'utf8'), 'no access');
    assert.deepEqual(fs.readdirSync(path.join(root, '..', 'quarantine')), []);
  });

it('preserves a partially moved quarantine on refusal and after a service restart', { skip: !compatible }, async t => {
  let moves = 0;
  const { cleanup, root, settings } = await fixture(t, {
    moveCandidate(old, next) {
      if (++moves === 2) throw Object.assign(Error('synthetic interrupted move'), { code: 'EPERM' });
      fs.renameSync(old, next);
    },
  });
  const dir = await complete(capture(root, cleanup, t));
  assert.equal(await cleanup.execute(cleanup.preview().plan.id), true);
  const interruption = cleanup.view();
  assert.equal(interruption.history[0].result, 'held');
  assert.equal(interruption.history[0].logicalBytes, '0');
  const held = path.join(root, '..', 'quarantine', interruption.pending.quarantine, 'segment-1.log');
  assert.equal(fs.readFileSync(held, 'utf8'), 'first---');
  assert.equal(fs.readFileSync(path.join(dir, 'segment-2.log'), 'utf8'), 'second');
  assert.equal(fs.existsSync(path.join(dir, 'segment-1.log')), false);
  cleanup.stop();
  const restarted = createStorageCleanup(settings);
  t.after(() => restarted.stop());
  const plan = restarted.preview().plan;
  assert.deepEqual(plan.candidates, []);
  assert.equal(plan.skipped['manual-recovery'], 1);
  assert.equal(await restarted.execute(plan.id), false);
  assert.equal(moves, 2);
  assert.equal(fs.readFileSync(held, 'utf8'), 'first---');
});

it('holds the payload if the plan expires before the next approved move', { skip: !compatible }, async t => {
  let time = Date.now() + 10 * DAY;
  let moves = 0;
  const { cleanup, root } = await fixture(t, {
    now: () => time,
    moveCandidate(old, next) {
      fs.renameSync(old, next);
      moves++;
      time += 6 * 60 * 1000;
    },
  });
  const dir = await complete(capture(root, cleanup, t));
  assert.equal(await cleanup.execute(cleanup.preview().plan.id), true);
  const result = cleanup.view();
  const quarantine = path.join(root, '..', 'quarantine', result.pending.quarantine);
  assert.equal(result.history[0].reason, 'plan-expired');
  assert.equal(result.history[0].logicalBytes, '0');
  assert.equal(moves, 1);
  assert.equal(fs.readFileSync(path.join(quarantine, 'segment-1.log'), 'utf8'), 'first---');
  assert.equal(fs.readFileSync(path.join(dir, 'segment-2.log'), 'utf8'), 'second');
});

it('ignores forged and failed receipts, invalidates old policy plans, and schedules an opted-in run',
  { skip: !compatible }, async t => {
    const { cleanup, root } = await fixture(t, { tickMs: 20 });
    const forgedRun = capture(root, { settled: undefined }, t, 'T-0001');
    const forged = await complete(forgedRun);
    const failed = await complete(capture(root, cleanup, t, 'T-0002'), 'failed bytes', false);
    const ordinary = await complete(capture(root, cleanup, t, 'T-0003'));
    const old = cleanup.preview().plan;
    assert.equal(old.candidates.length, 1);
    assert.equal(await cleanup.execute(null, 'automatic'), false);
    assert.equal(await cleanup.setPolicy({ days: 14, automatic: false }), true);
    assert.equal(await cleanup.execute(old.id), false);
    assert.equal(cleanup.preview().plan.skipped.retention, 1);
    assert.equal(await cleanup.setPolicy({ days: 7, automatic: true }), true);
    cleanup.start();
    await waitFor(() => cleanup.view().history.some(row => row.trigger === 'automatic' && row.result === 'removed'),
      undefined, 'the opted-in schedule to settle');
    assert.deepEqual(fs.readdirSync(ordinary), ['capture.json']);
    assert.ok(fs.existsSync(path.join(forged, 'segment-1.log')));
    assert.ok(fs.existsSync(path.join(failed, 'segment-1.log')));
    assert.equal(await cleanup.setPolicy({ days: 7, automatic: false }), true);
    assert.equal(await cleanup.execute(null, 'automatic'), false);
  });

it('preserves output when the private ledger becomes unreadable', { skip: !compatible }, async t => {
  const { cleanup, root } = await fixture(t);
  const dir = await complete(capture(root, cleanup, t));
  const plan = cleanup.preview().plan;
  fs.writeFileSync(path.join(root, '..', 'state.json'), 'partial writer state\n');
  assert.equal(await cleanup.execute(plan.id), false);
  assert.ok(cleanup.view().warning);
  assert.equal(fs.readFileSync(path.join(dir, 'segment-1.log'), 'utf8'), 'first---');
});

it('keeps a failed ledger stage bounded and performs no payload move while it exists', { skip: !compatible }, async t => {
  const { cleanup, root } = await fixture(t);
  const dir = await complete(capture(root, cleanup, t));
  const plan = cleanup.preview().plan;
  const pending = path.join(root, '..', 'state.pending');
  fs.writeFileSync(pending, 'preserve the failed stage\n');
  assert.equal(await cleanup.execute(plan.id), false);
  assert.equal(await cleanup.setPolicy({ days: 9, automatic: true }), false);
  assert.equal(fs.readFileSync(pending, 'utf8'), 'preserve the failed stage\n');
  assert.deepEqual(fs.readdirSync(path.join(root, '..', 'quarantine')), []);
  assert.equal(fs.readFileSync(path.join(dir, 'segment-1.log'), 'utf8'), 'first---');
});

it('a second cooperating board preserves the plan and payload while the namespace is locked',
  { skip: !compatible }, async t => {
    const { cleanup, root, settings } = await fixture(t);
    const dir = await complete(capture(root, cleanup, t));
    const second = createStorageCleanup(settings);
    t.after(() => second.stop());
    const plan = second.preview().plan;
    const lock = path.join(root, '..', 'cleanup.lock');
    const fd = fs.openSync(lock, 'wx', 0o600);
    try {
      assert.equal(await second.execute(plan.id), false);
      assert.equal(await second.setPolicy({ automatic: true, days: 10 }), false);
      assert.equal(fs.readFileSync(path.join(dir, 'segment-1.log'), 'utf8'), 'first---');
      assert.deepEqual(fs.readdirSync(path.join(root, '..', 'quarantine')), []);
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
  });

it('refuses managed allocation inside a declared read-only inventory root', { skip: !compatible }, async t => {
  const { home, sandbox, project } = await fixture(t, { enabled: false }, true);
  const cleanup = createStorageCleanup({
    home, project, projectRoots: [sandbox], enabled: true, getWindowsAuthority: async () => true,
  });
  t.after(() => cleanup.stop());
  assert.equal(await cleanup.prepareCaptureRoot(), null);
  assert.equal(await cleanup.setPolicy({ automatic: false, days: 7 }), false);
  assert.deepEqual(fs.readdirSync(home), []);
  const alias = path.join(sandbox, 'declared-alias');
  fs.symlinkSync(home, alias, 'junction');
  const observations = [];
  const inventory = createStorageInventory({
    boardProject: project,
    rootsConfig: JSON.stringify([{ label: 'Linked root', path: alias }]),
    localWindows: async () => new Set([path.parse(alias).root.toLowerCase()]),
    io: {
      ...fs.promises,
      lstat: (...args) => {
        observations.push(['lstat', args[0]]);
        return fs.promises.lstat(...args);
      },
      realpath: (...args) => {
        observations.push(['realpath', args[0]]);
        return fs.promises.realpath(...args);
      },
    },
  });
  const aliased = createStorageCleanup({
    home, project, projectRoots: inventory.configuredRoots(), checkConfiguredRoots: inventory.checkConfiguredRoots,
    enabled: true, getWindowsAuthority: async () => true,
  });
  t.after(() => aliased.stop());
  t.after(() => inventory.stop());
  assert.equal(aliased.view().warning, 'configured-roots-pending');
  assert.deepEqual(observations, []);
  assert.equal(await aliased.prepareCaptureRoot(), null);
  assert.ok(observations.some(([operation, name]) => operation === 'lstat' && name === alias));
  assert.ok(!observations.some(([operation, name]) => operation === 'realpath' && name === alias));
  const count = observations.length;
  assert.equal(aliased.preview().warning, 'configured-roots-unverified');
  assert.equal(observations.length, count);
  assert.deepEqual(fs.readdirSync(home), []);
});

it('uses the real Windows ownership verifier and preserves output on preview-only authority',
  { skip: process.platform !== 'win32' }, async t => {
    const observed = [];
    const { cleanup, root, sandbox, home } = await fixture(t, {
      async getWindowsAuthority(paths) {
        const result = await inspectWindowsCleanupAuthority(paths);
        observed.push({ ...result, inputs: paths.length });
        return result.ok;
      },
    }, true);
    const protectedFile = path.join(sandbox, 'outside-capture.txt');
    fs.writeFileSync(protectedFile, 'outside the approved capture');
    const original = fs.lstatSync(protectedFile, { bigint: true });
    if (!root) {
      t.diagnostic(JSON.stringify({ windowsAuthority: observed, outcome: cleanup.view().warning, managedWrites: 0 }));
      assert.ok(observed.some(result => !result.ok));
      assert.equal(cleanup.view().warning, 'namespace-unverified');
      assert.deepEqual(fs.readdirSync(home), []);
      return;
    }
    const dir = await complete(capture(root, cleanup, t));
    const plan = cleanup.preview().plan;
    assert.equal(plan.candidates.length, 1);
    const admitted = await cleanup.execute(plan.id);
    const final = cleanup.view();
    t.diagnostic(JSON.stringify({ windowsAuthority: observed, outcome: final.history[0]?.result || final.warning }));
    assert.ok(observed.length > 0);
    assert.equal(fs.readFileSync(protectedFile, 'utf8'), 'outside the approved capture');
    const after = fs.lstatSync(protectedFile, { bigint: true });
    assert.deepEqual([after.ino, after.mtimeNs, after.ctimeNs], [original.ino, original.mtimeNs, original.ctimeNs]);
    if (admitted && final.history[0].result === 'removed') {
      assert.deepEqual(fs.readdirSync(dir), ['capture.json']);
    } else {
      const held = final.pending ? path.join(root, '..', 'quarantine', final.pending.quarantine) : dir;
      const preserved = [dir, held].map(folder => path.join(folder, 'segment-1.log'))
        .find(file => fs.existsSync(file));
      assert.ok(preserved);
      assert.equal(fs.readFileSync(preserved, 'utf8'), 'first---');
      assert.ok(final.warning || final.history[0].reason);
    }
  });

it('the real Storage API binds cleanup to direct local approval and managed namespace authority',
  { skip: !compatible }, async t => {
    const { cleanup, root, project, home } = await fixture(t);
    const kept = path.join(project, 'project-file');
    fs.writeFileSync(kept, 'keep');
    const captureDir = await complete(capture(root, cleanup, t));
    const before = currentState(root);
    // A configured-root refusal would stop the policy request before Windows can prove the namespace.
    const server = await startCleanupBoard(t, project, home);
    assert.equal((await postCleanup(server, 'preview', {}, { Origin: 'http://outside.invalid' })).status, 403);
    assert.equal((await postCleanup(server, 'preview', {}, { 'X-Forwarded-For': '127.0.0.1' })).status, 403);
    assert.equal((await postCleanup(server, 'run', { path: kept })).status, 400);
    assert.equal((await postCleanup(server, 'policy', { days: 0, automatic: true })).status, 400);
    assert.equal((await postCleanup(server, 'run', { planId: '0'.repeat(32) })).status, 409);
    const preview = await readJson(await postCleanup(server, 'preview', {}));
    assert.equal(preview.cleanup.plan.skipped.retention, 1);
    assert.deepEqual(preview.cleanup.plan.candidates, []);
    const policy = await postCleanup(server, 'policy', { days: 5, automatic: false });
    const updated = await readJson(policy);
    t.diagnostic(JSON.stringify({ policyStatus: policy.status, warning: updated.cleanup.warning }));
    if (policy.ok) {
      assert.equal(policy.status, 200);
      assert.equal(updated.cleanup.policy.days, 5);
      assert.equal(updated.cleanup.plan, null);
    } else {
      assert.equal(process.platform, 'win32');
      assert.equal(policy.status, 409);
      assert.equal(updated.cleanup.warning, 'namespace-unverified');
      assert.deepEqual(currentState(root), before);
      assert.deepEqual(fs.readdirSync(path.join(root, '..', 'quarantine')), []);
    }
    assert.equal(fs.readFileSync(path.join(captureDir, 'segment-1.log'), 'utf8'), 'first---');
    assert.equal(fs.readFileSync(kept, 'utf8'), 'keep');
  });

it('the real Storage API shows selected measured hints and refuses a configured root replaced by a junction',
  { skip: !compatible }, async t => {
    const { cleanup, root, project, home } = await fixture(t);
    const output = path.join(project, 'candidate-output');
    const unselected = path.join(project, 'other-output');
    fs.mkdirSync(path.join(output, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(unselected, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(output, 'dist', 'project-file'), 'keep');
    fs.writeFileSync(path.join(unselected, 'dist', 'other-file'), 'other');
    const captureDir = await complete(capture(root, cleanup, t));
    const before = currentState(root);
    const selected = 'Owned project output';
    const other = 'Other project output';
    const server = await startCleanupBoard(t, project, home, {
      BRIEFBOARD_STORAGE_ROOTS: JSON.stringify([{ label: selected, path: output }, { label: other, path: unselected }]),
      BRIEFBOARD_CLEANUP_PREVIEW_LABELS: selected,
    });
    const live = await waitFor(async () => {
      const state = await readJson(await fetch(server.baseUrl + '/api/storage'));
      return state.latest && !state.active && state;
    }, undefined, 'the configured output inventory to settle');
    const { warnings, reason, driveProof } = live.latest;
    assert.deepEqual(live.lastComplete?.projects.map(row => [row.label, row.coverage]),
      [[selected, 'measured'], [other, 'measured']], JSON.stringify({
        volumeWarning: live.volumeWarning, warnings, reason, driveProof,
      }));
    assert.deepEqual(live.cleanup.hints, [{ label: selected, coverage: 'measured', logicalBytes: '4' }]);

    const held = path.join(project, 'held-output');
    fs.renameSync(output, held);
    fs.symlinkSync(held, output, 'junction');
    const policy = await postCleanup(server, 'policy', { days: 5, automatic: false });
    const updated = await readJson(policy);
    t.diagnostic(JSON.stringify({ policyStatus: policy.status, warning: updated.cleanup.warning }));
    assert.equal(policy.status, 409);
    assert.equal(updated.cleanup.warning, 'configured-roots-unverified');
    assert.equal(updated.cleanup.automaticAvailable, false);
    assert.deepEqual(currentState(root), before);
    assert.deepEqual(fs.readdirSync(path.join(root, '..', 'quarantine')), []);
    assert.equal(fs.readFileSync(path.join(captureDir, 'segment-1.log'), 'utf8'), 'first---');
    assert.equal(fs.readFileSync(path.join(held, 'dist', 'project-file'), 'utf8'), 'keep');
  });
