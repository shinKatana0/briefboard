'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Writable } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');

const SEGMENT_BYTES = 20 * 1024 * 1024;
const RUN_BYTES = 100 * 1024 * 1024;
const RETAIN_DAYS = 7;
const SEGMENTS = RUN_BYTES / SEGMENT_BYTES;
const RECEIPT = 'capture.json';
const RECEIPT_BYTES = 16 * 1024;
const CAPTURE_KIND = 'ordinary-briefing';
const RUN_NAME = /^(T-\d{4})-ordinary-([0-9a-f]{32})$/;
const FILE_NAME = /^(?:retiring-[0-9a-f]{32}-)?segment-[1-9]\d{0,15}\.log$/;
const DECIMAL = /^\d{1,20}$/;
const SIGNED_DECIMAL = /^-?\d{1,20}$/;
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) |
  (fs.constants.O_NONBLOCK ?? 0);

function ordinaryLogPath(root, taskId) {
  return path.join(root, `${taskId}-ordinary-${randomUUID().replaceAll('-', '')}`);
}

function refused() {
  return Object.assign(new Error('ordinary log ownership could not be verified'), { code: 'EOWNERSHIP' });
}

function identity(stat) {
  if (stat.ino <= 0n) throw refused();
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function sameIdentity(stat, expected) {
  return String(stat.dev) === expected.dev && String(stat.ino) === expected.ino;
}

function safeDirectory(dir, expected) {
  for (const parent of [path.dirname(path.dirname(dir)), path.dirname(dir), dir]) {
    const stat = fs.lstatSync(parent, { bigint: true });
    if (!stat.isDirectory() || (parent === dir && expected && !sameIdentity(stat, expected))) {
      throw refused();
    }
    if (parent === dir) return identity(stat);
  }
}

function prepareOrdinaryLogRoot(root) {
  const parent = path.dirname(root);
  if (!fs.lstatSync(path.dirname(parent)).isDirectory()) throw refused();
  for (const dir of [parent, root]) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!fs.lstatSync(dir).isDirectory()) throw refused();
  }
}

function requireMissing(name) {
  try {
    fs.lstatSync(name);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw refused();
}

function regular(stat, file, { exact = true } = {}) {
  return stat.isFile() && stat.nlink === 1n && sameIdentity(stat, file) &&
    (exact ? stat.size === BigInt(file.bytes) : stat.size >= BigInt(file.bytes)) &&
    (file.mtimeNs === undefined || String(stat.mtimeNs) === file.mtimeNs) &&
    (file.ctimeNs === undefined || String(stat.ctimeNs) === file.ctimeNs);
}

function readBytes(name, maxBytes, { file, exact = true } = {}) {
  const check = (stat) => file
    ? regular(stat, file, { exact })
    : stat.isFile() && stat.nlink === 1n && stat.size <= BigInt(maxBytes);
  const observed = fs.lstatSync(name, { bigint: true });
  if (!check(observed)) throw refused();
  const fd = fs.openSync(name, READ_FLAGS);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!check(stat) || !sameIdentity(stat, identity(observed))) throw refused();
    const size = file ? file.bytes : Number(stat.size);
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const count = fs.readSync(fd, buffer, offset, length - offset, size - length + offset);
      if (!count) throw refused();
      offset += count;
    }
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

function readTail(dir, state, maxBytes, { live = false } = {}) {
  safeDirectory(dir, state.directory);
  const newest = [];
  let received = 0;
  for (const file of [...state.files].reverse()) {
    if (received === maxBytes) break;
    const chunk = readBytes(path.join(dir, file.name), maxBytes - received, { file, exact: !live });
    newest.push(chunk);
    received += chunk.length;
  }
  const bytes = Buffer.concat(newest.reverse(), received);
  const truncated = state.totalBytes > received;
  const headMissing = state.files.some((file) => file.name === 'segment-1.log')
    ? state.files.reduce((sum, file) => sum + file.bytes, 0) > received
    : received > 0;
  let first = 0;
  if (headMissing) {
    const newline = bytes.indexOf(10);
    if (newline !== -1 && newline < bytes.length - 1) {
      first = newline + 1;
    } else {
      // A long final line is still useful. Skip continuation bytes at the cut.
      while (first < bytes.length && (bytes[first] & 0xc0) === 0x80) first++;
    }
  }
  const lines = [];
  if (state.rollovers) lines.push(`[briefboard] ordinary log rolled over ${state.rollovers} time(s)`);
  if (truncated) lines.push('[briefboard] ordinary log output was truncated');
  if (state.failureCode) lines.push(`[briefboard] ordinary log capture stopped: ${state.failureCode}`);
  const text = new StringDecoder('utf8').write(bytes.subarray(first));
  return {
    ok: true,
    text: lines.length ? `${lines.join('\n')}\n${text}` : text,
    totalBytes: state.totalBytes,
    truncated,
  };
}

function readOrdinaryTail(root, dir, maxBytes, owner) {
  try {
    const match = RUN_NAME.exec(path.basename(dir));
    if (!match || path.dirname(dir) !== root || match[1] !== owner.id) throw refused();
    const directory = safeDirectory(dir);
    const state = JSON.parse(readBytes(path.join(dir, RECEIPT), RECEIPT_BYTES).toString('utf8'));
    if (state.version !== 1 || state.producer !== 'briefing' || state.classification !== 'ordinary' ||
        state.taskId !== owner.id || state.runId !== match[2] || state.startedAt !== owner.startedAt ||
        state.directory?.dev !== directory.dev || state.directory?.ino !== directory.ino ||
        !['success', 'failed'].includes(state.outcome) ||
        !Number.isSafeInteger(state.totalBytes) || state.totalBytes < 0 ||
        !Number.isSafeInteger(state.rollovers) || state.rollovers < 0 ||
        (state.failureCode != null && !/^[A-Z0-9_]{1,24}$/.test(state.failureCode)) ||
        !Array.isArray(state.files) || state.files.length > SEGMENTS ||
        new Set(state.files.map((file) => file?.name)).size !== state.files.length ||
        !state.files.every((file) => file && FILE_NAME.test(file.name) &&
          typeof file.dev === 'string' && DECIMAL.test(file.dev) &&
          typeof file.ino === 'string' && DECIMAL.test(file.ino) &&
          file.nlink === 1 &&
          typeof file.mtimeNs === 'string' && SIGNED_DECIMAL.test(file.mtimeNs) &&
          typeof file.ctimeNs === 'string' && SIGNED_DECIMAL.test(file.ctimeNs) &&
          Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= SEGMENT_BYTES)) {
      throw refused();
    }
    return readTail(dir, state, maxBytes);
  } catch (error) {
    return { ok: false, code: error.code, error: error.message };
  }
}

class OrdinarySessionLog extends Writable {
  constructor(dir, {
    startedAt,
    diagnose = () => {},
    segmentBytes = SEGMENT_BYTES,
    segmentCount = SEGMENTS,
    retainDays = RETAIN_DAYS,
    io = fs.promises,
    renameSegment = fs.renameSync,
    onSettled,
  }) {
    super({ highWaterMark: 64 * 1024 });
    if (!Number.isSafeInteger(segmentBytes) || segmentBytes < 4 || segmentBytes > SEGMENT_BYTES) {
      throw new RangeError('invalid ordinary log segment size');
    }
    if (!Number.isSafeInteger(segmentCount) || segmentCount < 1 || segmentCount > SEGMENTS ||
        !Number.isSafeInteger(retainDays) || retainDays < 1 || retainDays > 365) {
      throw new RangeError('invalid ordinary log policy');
    }
    const [, taskId, runId] = RUN_NAME.exec(path.basename(dir));
    safeDirectory(path.dirname(dir));
    fs.mkdirSync(dir, { mode: 0o700 });
    this.dir = dir;
    this.io = io;
    this.diagnose = diagnose;
    this.renameSegment = renameSegment;
    this.onSettled = onSettled;
    this.segmentBytes = segmentBytes;
    this.segmentCount = segmentCount;
    this.state = {
      version: 1,
      producer: 'briefing',
      classification: 'ordinary',
      taskId,
      runId,
      startedAt,
      directory: safeDirectory(dir),
      retainDays,
      totalBytes: 0,
      rollovers: 0,
      files: [],
    };
    this.sequence = 0;
    this.operation = Promise.resolve();
  }

  fail(error) {
    if (this.state.failureCode) return;
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,24}$/.test(error.code)
      ? error.code
      : 'EIO';
    this.state.failureCode = code;
    try {
      this.diagnose(code);
    } catch {
      // A diagnostic cannot stop the shared drain.
    }
  }

  async closeSegment() {
    if (!this.handle) return;
    const handle = this.handle;
    this.handle = null;
    await handle.close();
  }

  retireOldest() {
    const files = this.state.files;
    const file = files[0];
    const from = path.join(this.dir, file.name);
    const quarantined = `retiring-${randomUUID().replaceAll('-', '')}-${file.name}`;
    const to = path.join(this.dir, quarantined);
    safeDirectory(this.dir, this.state.directory);
    if (!regular(fs.lstatSync(from, { bigint: true }), file)) throw refused();
    // Our writer is the sole publisher in this exclusive directory. A fresh
    // random quarantine name and identity recheck also catch accidental reuse.
    requireMissing(to);
    this.renameSegment(from, to);
    file.name = quarantined;
    safeDirectory(this.dir, this.state.directory);
    if (!regular(fs.lstatSync(to, { bigint: true }), file)) throw refused();
    fs.unlinkSync(to);
    files.shift();
  }

  async nextSegment() {
    await this.closeSegment();
    if (this.destroyed) return;
    if (this.state.files.length === this.segmentCount) this.retireOldest();
    safeDirectory(this.dir, this.state.directory);
    const name = `segment-${++this.sequence}.log`;
    this.handle = await this.io.open(path.join(this.dir, name), 'wx', 0o600);
    const stat = await this.handle.stat({ bigint: true });
    const file = { name, bytes: 0, ...identity(stat) };
    safeDirectory(this.dir, this.state.directory);
    if (!regular(fs.lstatSync(path.join(this.dir, name), { bigint: true }), file)) throw refused();
    this.state.files.push(file);
    if (this.sequence > 1) this.state.rollovers++;
  }

  async writeChunk(chunk) {
    this.state.totalBytes += chunk.length;
    if (this.state.failureCode) return;
    let offset = 0;
    while (offset < chunk.length && !this.destroyed) {
      if (!this.handle || this.state.files.at(-1).bytes === this.segmentBytes) {
        await this.nextSegment();
        if (this.destroyed) return;
      }
      const file = this.state.files.at(-1);
      const length = Math.min(chunk.length - offset, this.segmentBytes - file.bytes);
      const { bytesWritten } = await this.handle.write(chunk, offset, length, file.bytes);
      if (!bytesWritten) throw refused();
      file.bytes += bytesWritten;
      offset += bytesWritten;
    }
  }

  _write(chunk, _encoding, callback) {
    this.operation = this.writeChunk(chunk).catch(async (error) => {
      this.fail(error);
      // A failed native write may have persisted a prefix. Take its size only
      // from the same still-open regular file and only inside the byte cap.
      const file = this.state.files.at(-1);
      try {
        if (this.handle && file) {
          const stat = await this.handle.stat({ bigint: true });
          if (regular(stat, file, { exact: false }) && stat.size <= BigInt(this.segmentBytes)) {
            file.bytes = Number(stat.size);
          }
        }
      } catch {
        // The uncertain file remains protected.
      }
      try {
        await this.closeSegment();
      } catch (problem) {
        this.fail(problem);
      }
    });
    this.operation.then(() => callback());
  }

  async publish() {
    let closedAt = null;
    try {
      await this.closeSegment();
      closedAt = new Date().toISOString();
    } catch (error) {
      this.fail(error);
    }
    if (this.destroyed) return;
    const state = this.state;
    const files = [];
    for (const file of state.files) {
      try {
        const stat = fs.lstatSync(path.join(this.dir, file.name), { bigint: true });
        if (!regular(stat, file)) throw refused();
        files.push({ ...file, nlink: 1, mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) });
      } catch (error) {
        this.fail(error);
      }
    }
    const receipt = {
      ...state,
      files,
      discardedBytes: state.totalBytes - files.reduce((sum, file) => sum + file.bytes, 0),
      closedAt,
      settledAt: new Date().toISOString(),
      outcome: this.success && !state.failureCode ? 'success' : 'failed',
    };
    const stage = path.join(this.dir, 'capture.pending');
    const destination = path.join(this.dir, RECEIPT);
    safeDirectory(this.dir, state.directory);
    await this.io.writeFile(stage, `${JSON.stringify(receipt)}\n`, { flag: 'wx', mode: 0o600 });
    if (this.destroyed) return;
    safeDirectory(this.dir, state.directory);
    requireMissing(destination);
    await this.io.rename(stage, destination);
    if (!this.destroyed && receipt.outcome === 'success' && this.onSettled) {
      await this.onSettled(this.dir, receipt);
    }
  }

  _final(callback) {
    this.operation = this.publish().catch((error) => this.fail(error));
    this.operation.then(() => callback());
  }

  _destroy(error, callback) {
    this.operation.then(() => this.closeSegment()).catch((problem) => this.fail(problem))
      .then(() => callback(error));
  }

  readTail(maxBytes) {
    try {
      return readTail(this.dir, this.state, maxBytes, { live: true });
    } catch (error) {
      return { ok: false, code: error.code, error: error.message };
    }
  }

  get prefersLiveTail() {
    return !this.closed || Boolean(this.state.failureCode);
  }
}

module.exports = {
  CAPTURE_KIND,
  SEGMENT_BYTES,
  RUN_BYTES,
  RETAIN_DAYS,
  ordinaryLogPath,
  prepareOrdinaryLogRoot,
  OrdinarySessionLog,
  readOrdinaryTail,
};
