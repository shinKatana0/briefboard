'use strict';

// A read failure that is not EISDIR, injected into a REAL board process
// (T-0548).
//
// The card is not about an errno. EISDIR — a directory where the store file
// should be — is the one a test can arrange with mkdir on any platform, and it
// is the one the reproduction used; EACCES, EPERM, EBUSY (a Windows file lock)
// and EIO reach exactly the same branch and none of them can be produced on
// demand on every machine the suite runs on. A permissions test that only runs
// on POSIX exercises nothing on the Windows machine this project is developed
// on, and the reviewer would be told a class was covered when one errno was.
//
// So the failure is injected at the syscall itself and nothing above it is
// simulated: the board is a real `node server/server.js`, the route, the
// reader, the socket and the answer are all the shipped ones, and the only
// thing this preload changes is what the operating system says when the store
// file is read. Loaded with `node --require`, so it is in place before
// server.js requires anything.
//
// It is scoped to one basename, given by the test. Everything else — the item
// schema the boundary reads at load, doc/backlog.md, ui/index.html — is read
// by the real fs, so a board under this preload is a working board that has one
// unreadable file.

const fs = require('fs');

const target = process.env.BRIEFBOARD_DENY_READ_BASENAME || '';
const code = process.env.BRIEFBOARD_DENY_READ_CODE || 'EACCES';
const real = fs.readFileSync;

fs.readFileSync = function denyingReadFileSync(file, ...rest) {
  if (target && typeof file === 'string' && file.endsWith(target)) {
    const err = new Error(`${code}: permission denied, read`);
    err.code = code;
    err.syscall = 'read';
    throw err;
  }
  return real.call(this, file, ...rest);
};
