'use strict';

// A throw planted in a REAL board's request path (T-0552).
//
// The card is about what happens when a route throws where nothing catches it,
// and every route that does so today has already been made total one at a time
// (T-0548 did the last two). So the fault has to be injected, and the choice is
// where: a stand-in handler would exercise a stand-in, and the two cases that
// matter most — a throw after the headers are on the wire, and a throw after the
// response has ended — only mean anything against the routes that really write
// headers early and really finish a response.
//
// So nothing above the fault is simulated. The board is a real
// `node server/server.js`, the route, the socket, the boundary and the answer
// are the shipped ones, and this preload changes exactly one call each time —
// the same shape as tests/fixtures/deny-store-read.js, which injects at the
// syscall for the same reason. Loaded with `node --require`, so it is in place
// before server.js requires anything.
//
// One mode per board, chosen with BRIEFBOARD_FAULT:
//
//   brief-read  fs.readFileSync of the named basename throws. GET
//               /api/brief/<id> reads its file with no try/catch around it, so
//               the throw leaves the route BEFORE any header is written.
//   sse-write   the SSE greeting write throws. GET /events has called
//               writeHead() by then, so the throw leaves the route with the
//               status line already spent — the ERR_HTTP_HEADERS_SENT case.
//   after-end   GET /api/board ends its response for real and THEN throws. No
//               route does this on purpose; it is the third state res can be
//               in, and the boundary must write nothing at all in it.
//
// Every mode is scoped to one basename, one chunk or one path, so a board under
// this preload is a working board with one broken call in it — which is what
// makes the healthy-route comparison in the same file worth anything.

const fs = require('fs');
const http = require('http');

// Recognisably a secret, so the leak assertion is a fact and not a judgement
// about whether a body "looks generic": if any part of the thrown error reaches
// the client, this string is in the response and the test is red.
const SECRET = process.env.BRIEFBOARD_FAULT_SECRET || 'sk-live-PLANTED-DO-NOT-LEAK';
const MODE = process.env.BRIEFBOARD_FAULT || '';
const BASENAME = process.env.BRIEFBOARD_FAULT_BASENAME || '';

// The message and the stack both carry it: a boundary that logged the message
// and answered with the stack would pass a one-sided check.
function planted(where) {
  const err = new Error(`planted ${where}: token=${SECRET} while reading /srv/briefboard/private/${SECRET}.key`);
  err.stack = `${err.message}\n    at plantedFrame (/srv/briefboard/private/secret-module.js:42:7)`;
  return err;
}

if (MODE === 'brief-read') {
  const real = fs.readFileSync;
  fs.readFileSync = function throwingReadFileSync(file, ...rest) {
    if (BASENAME && typeof file === 'string' && file.endsWith(BASENAME)) throw planted('reading a brief');
    return real.call(this, file, ...rest);
  };
}

if (MODE === 'sse-write') {
  // The exact greeting /events writes immediately after writeHead(). Scoped to
  // it so the board's every other write — including the boundary's own end() —
  // goes through untouched.
  const GREETING = 'data: connected\n\n';
  const real = http.ServerResponse.prototype.write;
  http.ServerResponse.prototype.write = function throwingWrite(chunk, ...rest) {
    if (chunk === GREETING) throw planted('writing the SSE greeting');
    return real.call(this, chunk, ...rest);
  };
}

if (MODE === 'after-end') {
  const real = http.ServerResponse.prototype.end;
  http.ServerResponse.prototype.end = function endThenThrow(...args) {
    const out = real.apply(this, args);
    // Scoped to one path: every other response — the readiness probe included —
    // must still end normally, or the board would never come up.
    if (this.req && this.req.url === '/api/board') throw planted('after the response ended');
    return out;
  };
}

// These failures happen in continuations of real route promises (T-0553).
// Throw only on the listed fixture responses, then allow the boundary to reply.
if (MODE === 'async-continuations') {
  const beforeHeaders = new Map([
    ['/api/git/T-0001', 1],
    ['/api/task/T-0004/resume', 1],
    ['/api/task/T-0005/open', 1],
    ['/api/task/T-0006/open', 2],
  ]);
  const writeHead = http.ServerResponse.prototype.writeHead;
  http.ServerResponse.prototype.writeHead = function throwBeforeHeaders(...args) {
    const route = this.req?.url;
    const remaining = beforeHeaders.get(route);
    if (args[0] === 200 && remaining) {
      beforeHeaders.set(route, remaining - 1);
      throw planted('writing the async response for ' + route);
    }
    return writeHead.apply(this, args);
  };

  const endFaults = new Set(['/api/git/T-0002', '/api/git/T-0003']);
  const end = http.ServerResponse.prototype.end;
  http.ServerResponse.prototype.end = function throwWhileEnding(...args) {
    const route = this.req?.url;
    if (!endFaults.delete(route)) return end.apply(this, args);
    if (route === '/api/git/T-0002') {
      this.flushHeaders();
      throw planted('after the async headers were sent');
    }
    end.apply(this, args);
    throw planted('after the async response ended');
  };

  const git = require('../../server/git');
  const createGitOps = git.createGitOps;
  git.createGitOps = function withTaggedRejection(...args) {
    const ops = createGitOps(...args);
    const inspect = ops.inspect;
    ops.inspect = (id) => id === 'T-0008'
      ? Promise.reject(Object.assign(new Error('fixture lookup refused'), { httpStatus: 409, reason: 'fixture-refusal' }))
      : inspect(id);
    return ops;
  };
}
