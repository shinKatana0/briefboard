'use strict';

// A test cannot block its own event loop while it is serving HTTP (T-0356).
//
// `spawnSync` runs the child to completion without giving this process a turn.
// So a CLI child that makes an HTTP request to a fixture RUNNING IN THIS PROCESS
// reaches a server that cannot answer until the child exits, and the child does
// not exit until it is answered. Both sides wait for the other.
//
// What makes it worth a guard rather than a note is how it presents. Not as a
// hang — the child has a deadline of its own and ends at it, so the test reports
// a request that took twenty seconds, which reads as A SLOW ENDPOINT. Measured
// here on 2026-08-24 (Windows 11, node v24.18.0) with a five-second child
// deadline: spawnSync returned after 5031 ms, status null, signal SIGTERM, error
// ETIMEDOUT, and both of the child's pipes empty. Nothing in that says deadlock,
// and nothing in it says the test never reached its subject.
//
// T-0350 met this and wrote `runCliAsync` for its own two cases. That leaves the
// shape writable by the next person, who will read the same twenty seconds the
// same way. So it is refused here instead, at the moment it would happen.
//
// WHAT IS REFUSED, and why not more. The deadlock needs the child to talk to
// this process, and the children that do that are briefboard's own programs —
// `tools/task.mjs` dialling a board or a model server. `git`, `tar`,
// `powershell.exe` and a `node -e` one-liner are spawned synchronously all over
// this suite and never dial anything of ours, so refusing every synchronous
// spawn would cost a pile of false alarms and catch nothing extra. The rule is
// therefore: a node child running a file from THIS repository, while this
// process is serving HTTP.
//
// There is no exemption list and no way to switch it off, on purpose (T-0189,
// T-0261): the way past it is to spawn asynchronously, which is available
// everywhere, is never wrong, and is what the message asks for.
//
// Installed from helpers/env.js, which every test file requires before anything
// else — so no file has to know this exists, which is the whole point.

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const childProcess = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

// The synchronous spawns node offers by an (command, args) pair. `execSync`
// takes a shell string instead, which cannot be parsed back into a program and
// its arguments with any confidence; nothing in this repository uses it, and a
// guard that guessed at a command line would be worse than no guard.
const BLOCKING_CALLS = ['spawnSync', 'execFileSync'];

const listening = new Set();
const watched = new WeakSet();

/**
 * Every http(s) server this process currently has listening — the fixtures a
 * blocked event loop would strand.
 *
 * Counted from `net.Server.prototype.listen` rather than from `createServer`,
 * because that is the one door all of them go through: `http.createServer()`,
 * `new http.Server()` and whatever a helper wraps them in. Raw `net` servers are
 * deliberately NOT counted — tests/helpers/board.js holds ports with them to
 * prove "already in use", and a held port needs no turn of the event loop to go
 * on being held, so it cannot deadlock anything.
 */
function trackListeningServers() {
  const realListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function listen(...args) {
    if ((this instanceof http.Server || this instanceof https.Server) && !watched.has(this)) {
      watched.add(this);
      this.on('listening', () => listening.add(this));
      this.on('close', () => listening.delete(this));
    }
    return realListen.apply(this, args);
  };
}

/** The ports this process is serving HTTP on, lowest first. */
function servingPorts() {
  const ports = [];
  for (const server of listening) {
    const address = server.address();
    if (address && typeof address === 'object') ports.push(address.port);
  }
  return ports.sort((a, b) => a - b);
}

const NODE_NAMES = new Set(['node', 'node.exe']);

/**
 * The repository-relative path of the briefboard program this child would run,
 * or null if it would not run one.
 *
 * A path is "ours" by where it resolves to, not by how it was written: the
 * suite passes absolute paths built from __dirname, and a temp-directory shim
 * of the same name is a different file and not our program.
 *
 * A `file://` URL is skipped rather than resolved. `path.resolve()` treats one
 * as a relative path and answers with it hanging off the current directory —
 * which, in a test run, is this repository, so every `--import` URL would come
 * back looking like our program. tests/screenshot-cli.test.js passes exactly
 * that (T-0356).
 */
function repoScriptIn(command, args) {
  if (!NODE_NAMES.has(path.basename(String(command || '')).toLowerCase())) return null;
  for (const arg of Array.isArray(args) ? args : []) {
    if (typeof arg !== 'string' || !/\.(?:mjs|cjs|js)$/i.test(arg) || arg.includes('://')) continue;
    const relative = path.relative(REPO_ROOT, path.resolve(arg));
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      return relative.replace(/\\/g, '/');
    }
  }
  return null;
}

/** The message to refuse this call with, or null if there is nothing wrong with it. */
function deadlockRefusal(command, args) {
  const ports = servingPorts();
  if (!ports.length) return null;
  const script = repoScriptIn(command, args);
  if (!script) return null;
  return (
    `a synchronous spawn of ${script} would deadlock: this process is serving HTTP on ` +
    `port ${ports.join(', ')} and a synchronous spawn does not give it a turn until the child ` +
    'has exited. If that child asks the fixture anything, the request cannot be answered and ' +
    'the child cannot exit — and the test ends at the CHILD\'s deadline, reporting a request ' +
    'that took twenty seconds rather than a test that never reached its subject (T-0356). ' +
    'Run the child asynchronously: runCliAsync() in tests/helpers/task-cli.js, or spawn() and ' +
    'await its close. There is no way to allow this call; the asynchronous form is never wrong.'
  );
}

function refuseBlockingSpawns() {
  for (const name of BLOCKING_CALLS) {
    const real = childProcess[name];
    childProcess[name] = function (command, args, options) {
      const refusal = deadlockRefusal(command, args);
      if (refusal) throw new Error(refusal);
      return real.call(this, command, args, options);
    };
  }
}

trackListeningServers();
refuseBlockingSpawns();

module.exports = { REPO_ROOT, BLOCKING_CALLS, servingPorts, repoScriptIn, deadlockRefusal };
