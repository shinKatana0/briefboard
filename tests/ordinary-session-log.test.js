'use strict';

require('./helpers/env.js');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { finished } = require('node:stream/promises');
const { describe, it } = require('node:test');
const { tempDir } = require('./helpers/tmp.js');
const { waitFor, SPAWN_WAIT_BUDGET_MS } = require('./helpers/wait.js');
const { createSessionRunner } = require('../server/sessions.js');
const {
  OrdinarySessionLog,
  RUN_BYTES,
  SEGMENT_BYTES,
  RETAIN_DAYS,
  ordinaryLogPath,
  readOrdinaryTail,
} = require('../server/ordinary-session-log.js');

const TASK = 'T-0001';
const STARTED = '2026-12-27T12:34:56.000Z';
const RECEIPT = 'capture.json';
const SIZE = 256;
const owner = { id: TASK, startedAt: STARTED };

function scenario(options = {}) {
  const project = tempDir('briefboard-ordinary-output-');
  const root = path.join(project, '.briefboard', 'sessions');
  fs.mkdirSync(root, { recursive: true });
  const dir = ordinaryLogPath(root, TASK);
  const codes = [];
  const stream = new OrdinarySessionLog(dir, {
    segmentBytes: SIZE,
    startedAt: STARTED,
    diagnose: (code) => codes.push(code),
    ...options,
  });
  return { root, dir, stream, codes };
}

function readReceipt(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, RECEIPT), 'utf8'));
}

async function write(stream, bytes) {
  await new Promise((resolve, reject) => {
    stream.write(bytes, (error) => error ? reject(error) : resolve());
  });
}

async function complete(stream, success = true) {
  stream.success = success;
  stream.end();
  await finished(stream);
}

function measuredFiles(dir, receipt) {
  const names = fs.readdirSync(dir).filter((name) => name !== RECEIPT).sort();
  assert.deepEqual(names, receipt.files.map(({ name }) => name).sort());
  return receipt.files.map((file) => {
    const stat = fs.lstatSync(path.join(dir, file.name), { bigint: true });
    assert.equal(stat.isFile(), true);
    assert.equal(stat.nlink, 1n);
    assert.equal(String(stat.dev), file.dev);
    assert.equal(String(stat.ino), file.ino);
    assert.equal(String(stat.mtimeNs), file.mtimeNs);
    assert.equal(String(stat.ctimeNs), file.ctimeNs);
    assert.equal(file.nlink, 1);
    assert.equal(Number(stat.size), file.bytes);
    return file.bytes;
  });
}

it('enforces the configured smaller ring and publishes the same settled receipt format', async () => {
  let settled;
  const { root, dir, stream } = scenario({ segmentCount: 2, retainDays: 14,
    onSettled: async (directory, receipt) => { settled = { directory, receipt }; } });
  const data = 'x'.repeat(3 * SIZE) + 'tail';
  await write(stream, data);
  await complete(stream);
  const receipt = readReceipt(dir);
  assert.equal(receipt.version, 1);
  assert.equal(receipt.retainDays, 14);
  assert.deepEqual(measuredFiles(dir, receipt), [SIZE, 4]);
  assert.deepEqual(settled, { directory: dir, receipt });
  const tail = readOrdinaryTail(root, dir, 1024, owner);
  assert.equal(tail.truncated, true);
  assert.equal(tail.text, '[briefboard] ordinary log rolled over 3 time(s)\n' +
    '[briefboard] ordinary log output was truncated\n' + data.slice(-SIZE - 4));
});

describe('ordinary output in the real session producer', () => {
  it('rolls both pipes, keeps split Unicode and reopens the settled tail under a new runner', async () => {
    const project = tempDir('briefboard-ordinary-session-');
    const messages = [];
    const script = [
      "const fs = require('node:fs')",
      "for (let i = 0; i < 128; i++) { fs.writeSync(1, 'out ' + 'a'.repeat(40) + '\\n'); fs.writeSync(2, 'err ' + 'b'.repeat(40) + '\\n'); }",
      `const deadline = Date.now() + ${SPAWN_WAIT_BUDGET_MS}`,
      "function waitForFile(name, ready) { const timer = setInterval(() => { if (fs.existsSync(name)) { clearInterval(timer); ready(); } else if (Date.now() >= deadline) process.exit(1); }, 20); }",
      "waitForFile('start-utf8', () => { fs.writeSync(1, Buffer.concat([Buffer.from('stdout before UTF-8\\n'), Buffer.from([0xf0, 0x9f])])); fs.writeSync(2, 'stderr between UTF-8\\n'); waitForFile('finish-output', () => fs.writeSync(1, Buffer.from([0x9a, 0x80, 0x0a]))); })",
    ].join('; ');
    const command = `"${process.execPath}" -e "${script}"`;
    const options = {
      project,
      command,
      ordinaryOutput: 'briefing',
      ordinarySegmentBytes: SIZE,
      logger: { error: (message) => messages.push(message), warn: (message) => messages.push(message) },
    };
    const runner = createSessionRunner(options);
    let restarted;
    try {
      const result = await runner.startSession(TASK);
      assert.equal(result.started, true);
      const dir = result.logPath;
      await waitFor(() => runner.readLogTail(TASK).totalBytes === 128 * 2 * 45,
        SPAWN_WAIT_BUDGET_MS, 'combined bulk output from the two pipes');
      fs.writeFileSync(path.join(project, 'start-utf8'), '');
      const live = await waitFor(() => {
        const tail = runner.readLogTail(TASK);
        return tail.ok && tail.text.includes('stdout before UTF-8') &&
          tail.text.includes('stderr between UTF-8') && tail;
      }, SPAWN_WAIT_BUDGET_MS, 'both pipes in the active ordinary log');
      assert.equal(live.truncated, true);
      assert.doesNotMatch(live.text, /\uFFFD/u);
      assert.equal(fs.existsSync(path.join(dir, RECEIPT)), false);
      assert.ok(fs.readdirSync(dir).length <= 5);
      fs.writeFileSync(path.join(project, 'finish-output'), '');
      await waitFor(() => fs.existsSync(path.join(dir, RECEIPT)), SPAWN_WAIT_BUDGET_MS, 'settled ordinary receipt');
      const receipt = readReceipt(dir);
      assert.equal(receipt.outcome, 'success');
      assert.equal(receipt.classification, 'ordinary');
      assert.equal(receipt.retainDays, RETAIN_DAYS);
      assert.ok(Date.parse(receipt.closedAt) <= Date.parse(receipt.settledAt));
      assert.equal(RUN_BYTES / SEGMENT_BYTES, 5);
      assert.ok(receipt.totalBytes > 5 * SIZE);
      assert.ok(receipt.rollovers > 5);
      const sizes = measuredFiles(dir, receipt);
      assert.deepEqual(sizes.slice(0, -1), [SIZE, SIZE, SIZE, SIZE]);
      assert.ok(sizes.at(-1) > 0 && sizes.at(-1) <= SIZE);
      assert.equal(receipt.discardedBytes, receipt.totalBytes - sizes.reduce((sum, n) => sum + n, 0));
      const first = runner.readLogTail(TASK);
      assert.equal(first.ok, true);
      assert.equal(first.truncated, true);
      assert.match(first.text, /ordinary log rolled over/);
      assert.match(first.text, /output was truncated/);
      assert.match(first.text, /stderr between UTF-8/);
      assert.match(first.text, /🚀/u);
      assert.doesNotMatch(first.text, /\uFFFD/u);
      await waitFor(() => {
        const record = JSON.parse(fs.readFileSync(path.join(runner.logDir, 'registry.json'), 'utf8'));
        return record.history.some((entry) => entry.id === TASK);
      }, SPAWN_WAIT_BUDGET_MS);
      await runner.shutdown();
      restarted = createSessionRunner({ ...options, ordinaryOutput: '' });
      await restarted.swept;
      assert.deepEqual(restarted.readLogTail(TASK), first);
      assert.deepEqual(messages, []);
    } finally {
      await runner.shutdown();
      if (restarted) await restarted.shutdown();
    }
  });

  it('protects output after a stop request even if the child reports exit zero', { skip: process.platform === 'win32' }, async () => {
    const project = tempDir('briefboard-ordinary-stopped-');
    const script = `process.on('SIGTERM', () => process.exit(0)); setTimeout(() => process.exit(1), ${SPAWN_WAIT_BUDGET_MS}); process.stdout.write('waiting for stop\\n')`;
    const runner = createSessionRunner({
      project,
      command: `"${process.execPath}" -e "${script}"`,
      ordinaryOutput: 'briefing',
    });
    try {
      const started = await runner.startSession(TASK);
      assert.equal(started.started, true);
      await waitFor(() => runner.readLogTail(TASK).text?.includes('waiting for stop'),
        SPAWN_WAIT_BUDGET_MS, 'the synthetic stop handler');
      assert.deepEqual(runner.stopSession(TASK), { stopped: true });
      await waitFor(() => fs.existsSync(path.join(started.logPath, RECEIPT)),
        SPAWN_WAIT_BUDGET_MS, 'the stopped ordinary receipt');
      assert.equal(runner.get(TASK).exitCode, 0);
      assert.equal(readReceipt(started.logPath).outcome, 'failed');
    } finally {
      await runner.shutdown();
    }
  });

  it('keeps unrecognized policy, worker, review and configured token captures on the original file', async () => {
    const script = "process.stdout.write('original output tokens: 17\\n')";
    const command = `"${process.execPath}" -e "${script}"`;
    const variants = [
      { ordinaryOutput: 'workers' },
      { kind: 'worker' },
      { kind: 'orchestrator' },
      { tokensPattern: 'tokens: (\\d+)', tokensMode: 'last' },
    ];
    for (const { kind, ...options } of variants) {
      const project = tempDir('briefboard-protected-session-');
      const runner = createSessionRunner({
        project,
        command,
        workerCommand: command,
        orchestratorCommand: command,
        ordinaryOutput: 'briefing',
        ordinarySegmentBytes: SIZE,
        ...options,
      });
      try {
        const result = await runner.startSession(TASK, { kind });
        assert.equal(result.started, true);
        assert.equal(path.extname(result.logPath), '.log');
        await waitFor(() => {
          const known = runner.get(TASK);
          return options.tokensPattern ? known.tokens === 17 : known.status === 'exited';
        }, SPAWN_WAIT_BUDGET_MS);
        await runner.shutdown();
        const contents = fs.readFileSync(result.logPath, 'utf8');
        assert.match(contents, /^original output tokens: 17\n/);
        assert.doesNotMatch(contents, /ordinary log/);
        assert.deepEqual(runner.readLogTail(TASK).text, contents);
      } finally {
        await runner.shutdown();
      }
    }
  });
});

it('refuses a redirected ordinary parent before creating a session directory or spawning', async () => {
  const project = tempDir('briefboard-ordinary-redirected-');
  const outside = tempDir('briefboard-ordinary-foreign-');
  const messages = [];
  const runner = createSessionRunner({
    project,
    command: `"${process.execPath}" -e "process.exit(4)"`,
    ordinaryOutput: 'briefing',
    logger: { error: (message) => messages.push(message), warn: () => {} },
  });
  try {
    fs.symlinkSync(outside, path.join(project, '.briefboard'), 'junction');
    assert.deepEqual(await runner.startSession(TASK), { started: false, reason: 'error' });
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.match(messages[0], /ordinary log root refused/);
  } finally {
    await runner.shutdown();
  }
});

describe('ordinary segment limits and settlement', () => {
  it('bounds a live tail, leaves no sixth segment at exact capacity, and seals the exit outcome', async () => {
    const { dir, root, stream } = scenario();
    const made = Buffer.alloc(5 * SIZE, 'q');
    await write(stream, made);
    assert.equal(fs.readdirSync(dir).length, 5);
    const live = stream.readTail(32);
    assert.equal(live.totalBytes, made.length);
    assert.equal(live.truncated, true);
    assert.ok(live.text.endsWith('q'.repeat(32)));
    assert.equal(readOrdinaryTail(root, dir, 32, owner).ok, false);
    await write(stream, Buffer.from('ü\n'));
    await complete(stream, false);
    const receipt = readReceipt(dir);
    assert.equal(receipt.outcome, 'failed');
    assert.equal(receipt.discardedBytes, SIZE);
    assert.deepEqual(measuredFiles(dir, receipt), [SIZE, SIZE, SIZE, SIZE, 3]);
    assert.match(readOrdinaryTail(root, dir, 32, owner).text, /ü\n$/);
  });

  it('drains after a rotation lock and preserves all previously owned bytes', async () => {
    const { root, dir, stream, codes } = scenario({
      renameSegment: () => { throw Object.assign(new Error('fixture lock'), { code: 'EPERM' }); },
    });
    await write(stream, Buffer.alloc(5 * SIZE + 19, 'p'));
    await write(stream, Buffer.alloc(3 * SIZE, 'n'));
    await complete(stream);
    const receipt = readReceipt(dir);
    assert.deepEqual(codes, ['EPERM']);
    assert.equal(receipt.outcome, 'failed');
    assert.equal(receipt.failureCode, 'EPERM');
    assert.equal(receipt.discardedBytes, 19 + 3 * SIZE);
    assert.deepEqual(measuredFiles(dir, receipt), Array(5).fill(SIZE));
    assert.match(readOrdinaryTail(root, dir, 32, owner).text, /capture stopped: EPERM/);
  });

  it('stops after a partial disk-full write without retrying or overwriting the prefix', async () => {
    let attempts = 0;
    const io = {
      ...fs.promises,
      async open(...args) {
        const real = await fs.promises.open(...args);
        return {
          stat: (...statArgs) => real.stat(...statArgs),
          close: () => real.close(),
          async write(chunk, offset, _length, position) {
            attempts++;
            await real.write(chunk, offset, 7, position);
            throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
          },
        };
      },
    };
    const { root, dir, stream, codes } = scenario({ io });
    await write(stream, Buffer.from('prefix\n' + 'tail'));
    await write(stream, Buffer.alloc(SIZE, 'x'));
    await complete(stream);
    const receipt = readReceipt(dir);
    assert.deepEqual(codes, ['ENOSPC']);
    assert.equal(attempts, 1);
    assert.equal(receipt.outcome, 'failed');
    assert.equal(receipt.discardedBytes, SIZE + 4);
    assert.deepEqual(measuredFiles(dir, receipt), [7]);
    const tail = readOrdinaryTail(root, dir, 32, owner);
    assert.match(tail.text, /capture stopped: ENOSPC/);
    assert.match(tail.text, /prefix\n$/);
  });

  it('keeps an interrupted run and refuses missing, incomplete or identity-mismatched receipts', async () => {
    const { root, dir, stream } = scenario();
    await write(stream, Buffer.from('keep the interrupted prefix\n'));
    const closed = finished(stream);
    stream.destroy();
    await assert.rejects(closed, { code: 'ERR_STREAM_PREMATURE_CLOSE' });
    assert.deepEqual(fs.readdirSync(dir), ['segment-1.log']);
    assert.equal(readOrdinaryTail(root, dir, 100, owner).code, 'ENOENT');
    fs.writeFileSync(path.join(dir, 'capture.pending'), '{"version":1}');
    assert.equal(readOrdinaryTail(root, dir, 100, owner).code, 'ENOENT');
    assert.equal(fs.readFileSync(path.join(dir, 'segment-1.log'), 'utf8'), 'keep the interrupted prefix\n');

    const settled = scenario();
    await write(settled.stream, Buffer.from('known evidence\n'));
    await complete(settled.stream);
    const file = path.join(settled.dir, 'segment-1.log');
    const received = readReceipt(settled.dir).files[0];
    fs.writeFileSync(file, 'other evidence\n');
    fs.utimesSync(file, new Date(10000000000), new Date(10000000000));
    const edited = fs.statSync(file, { bigint: true });
    assert.equal(String(edited.ino), received.ino);
    assert.equal(Number(edited.size), received.bytes);
    assert.equal(readOrdinaryTail(settled.root, settled.dir, 100, owner).code, 'EOWNERSHIP');
    fs.renameSync(file, path.join(settled.dir, 'preserved.log'));
    fs.copyFileSync(path.join(settled.dir, 'preserved.log'), file);
    assert.notEqual(String(fs.statSync(file, { bigint: true }).ino), received.ino);
    assert.equal(readOrdinaryTail(settled.root, settled.dir, 100, owner).code, 'EOWNERSHIP');
  });
});
