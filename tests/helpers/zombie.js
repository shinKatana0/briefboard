'use strict';

// Where a test gets a process that has stopped running — and the one place in
// the suite that writes `process.kill(pid, 0)` by hand (T-0202, T-0209).
//
// Windows frees a pid the moment the process ends, so a process that has exited
// is the whole of the case there. POSIX holds the pid until the parent reaps the
// child, and a parent that never wait()s — PID 1 in a plain container, a daemon
// started from something that does not wait — leaves a ZOMBIE sitting at that
// pid indefinitely, with `kill(pid, 0)` going on succeeding for it. That is what
// isProcessAlive() had to be taught to see through, and what a test staging the
// case has to prove it really staged.
//
// It lives here because two files need it: tests/leftovers.test.js, which asks
// what the sweep does about a dead board, and tests/process-states.test.js,
// which asks what the batched liveness check answers about one (T-0359). Two
// copies would be two copies of the measurement below and of the exemption in
// tests/suite-hygiene.test.js, whose whole value is that it names ONE file.

const fs = require('node:fs');
const path = require('node:path');
const { after } = require('node:test');
const { spawn, execFileSync } = require('node:child_process');

const { waitForExit } = require('./bounded.js');
const { tempDir } = require('./tmp.js');
const { waitFor } = require('./wait.js');
const { isProcessAlive } = require('../../server/sessions.js');

const WIN = process.platform === 'win32';

// The parent that will not reap is a Node process with its event loop blocked:
// libuv reaps a child from the loop when SIGCHLD arrives, so a loop that never
// comes back never reaps. A shell will not do — measured in node:22-bookworm,
// dash reaps a background child of `sh -c 'kid & sleep 3'` on its own.
const ZOMBIE_MAKER = [
  'const kid = require("child_process").spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });',
  'require("fs").writeFileSync(process.argv[1] + ".tmp", String(kid.pid));',
  'require("fs").renameSync(process.argv[1] + ".tmp", process.argv[1]);',
  'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
].join('\n');

const parents = [];
let dir = null;
let seq = 0;

function readPid(pidFile) {
  const pid = Number(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : NaN);
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

/** A pid nobody holds: this one was real, and has exited and been reaped. */
async function exitedPid() {
  const proc = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore', windowsHide: true });
  await waitForExit(proc);
  await waitFor(() => !isProcessAlive(proc.pid), undefined, `pid ${proc.pid} to be gone`);
  return proc.pid;
}

/**
 * A process that has stopped running, staged as far as this platform allows: a
 * zombie on POSIX, an exited pid on Windows, where there is no such state.
 */
async function stoppedPid() {
  if (WIN) return exitedPid();
  if (!dir) dir = tempDir('briefboard-zombie-');
  const pidFile = path.join(dir, `zombie-${++seq}.pid`);
  const parent = spawn(process.execPath, ['-e', ZOMBIE_MAKER, pidFile], {
    cwd: dir,
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
  });
  parents.push(parent);
  const pid = await waitFor(
    () => readPid(pidFile),
    undefined,
    'the short-lived child to report its pid'
  );
  // Asked of the machine directly, not through the code under test, so that this
  // staging is a fact about the container rather than a second reading of what
  // is being checked.
  await waitFor(
    () => {
      try {
        // No `stdio` of its own: execFileSync hands the output back as its
        // return value, and there is no pipe here for anything to block on.
        return execFileSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' })
          .trim()
          .startsWith('Z');
      } catch {
        return false;
      }
    },
    undefined,
    'the child to become a zombie its parent will not reap'
  );
  // Vacuity guard, and the whole reason the case exists: the only liveness check
  // Node has on every platform still says this corpse is alive.
  if (!tryKillZero(pid)) throw new Error(`pid ${pid} was freed, so nothing was staged`);
  return pid;
}

/** Whether `kill(pid, 0)` still succeeds — the check the product outgrew. */
function tryKillZero(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// The parents staged never to reap: their groups go, and the corpse in each
// stays one until something reaps it, which in a container without an init is
// nothing. A handful of pids per file, and they hold no resources.
after(() => {
  for (const proc of parents.splice(0)) {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
});

module.exports = { stoppedPid, exitedPid };
