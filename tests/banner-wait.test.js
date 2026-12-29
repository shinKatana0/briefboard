'use strict';

// T-0352: startBoard() used to wait for `sessions: ` and call it the banner's
// last line. It had not been since T-0122/T-0159 added `worker:`, `review:` and
// `watchdog:` after it, and T-0347 added a conditional `model:` after those — so
// the wait resolved with three or four lines unwritten while its comment said
// otherwise. Nothing was red, because the board prints the whole banner in one
// synchronous block and the lines almost always arrive together.
//
// The repair is not to name the new last line: that buys the same accident a
// later date, and a fifth line will be added. waitForBanner() now promises only
// the port, and a test that READS a line waits for that line. What is asserted
// here is that promise — against boards whose banners are deliberately nothing
// like the real one's, because a helper that still knew which line was last
// would fail every case below and pass every case in the rest of the suite.
//
// The board these cases start is a stand-in, for the same reason the exit-budget
// tests use `node -e` rather than a real board: the subject is the helper, and a
// real board can only ever print the one banner it prints today.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');

// A board-shaped process: it binds a kernel-assigned port, prints a first line
// in the shape helpers/board.js reads the port out of, then prints whatever
// banner the case dictated, and answers 200 at / so waitUntilReady() is happy.
//
// FAKE_BANNER is the banner AFTER the URL line, FAKE_LATE is a line printed a
// beat later — the shape of anything a board says once it is already up.
const FAKE_BOARD = `
'use strict';
const http = require('node:http');
const lines = JSON.parse(process.env.FAKE_BANNER || '[]');
const late = process.env.FAKE_LATE || '';
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('stand-in board');
});
server.listen(0, '127.0.0.1', () => {
  console.log('briefboard: http://127.0.0.1:' + server.address().port);
  for (const line of lines) console.log(line);
  if (late) setTimeout(() => console.log(late), 250);
});
`;

const boards = [];
let scriptPath = null;

afterEach(async () => {
  while (boards.length) await boards.pop().stop();
});

function fakeBoardScript() {
  if (!scriptPath) {
    scriptPath = path.join(tempDir('briefboard-banner-'), 'stand-in-board.js');
    fs.writeFileSync(scriptPath, FAKE_BOARD, 'utf8');
  }
  return scriptPath;
}

async function standIn(env = {}) {
  const root = tempDir('briefboard-banner-root-');
  const board = await startBoard(root, env, { serverPath: fakeBoardScript() });
  boards.push(board);
  return board;
}

const banner = (...lines) => ({ FAKE_BANNER: JSON.stringify(lines) });

// The real board's banner today, in order, with the values it prints stripped
// to the labels. Written down as data rather than as a rule, so that the cases
// below can add to it and take from it.
const TODAYS_LINES = [
  'project:    p',
  'bound:      127.0.0.1:1',
  'watching:   /doc',
  'trace:      /doc/x.json',
  'sessions:   off (no command)',
  'worker:     off (no command)',
  'review:     off (no command)',
  'watchdog:   off',
];

describe('the banner wait does not depend on which line is last (T-0352)', () => {
  it('finds the port with the banner the board prints today', async () => {
    const board = await standIn(banner(...TODAYS_LINES));
    // The port is the promise, and it is the port that is really serving: the
    // board answered a request on it before startBoard() returned.
    assert.ok(board.port > 0);
    assert.match(board.getStdout(), /^briefboard: /);
  });

  it('and with four more lines added after the one that used to end it', async () => {
    // The mutation the card asks for, in the only direction that matters: the
    // banner GREW. On the old helper these lines were simply not waited for; the
    // point of the case is that adding them changes nothing here at all.
    const board = await standIn(
      banner(...TODAYS_LINES, 'model:      m at http://127.0.0.1:1', 'cache:      off', 'quota:      off', 'plugins:    none')
    );
    assert.ok(board.port > 0);
  });

  it('and with no `sessions:` line in it at all', async () => {
    // This is the case that fails on the old helper, and it fails by HANGING:
    // waitForBanner() waits for a line that never comes and gives up at its 30 s
    // budget saying "server did not start" — the one thing that had not
    // happened, with the banner it did not recognise quoted in the message.
    // Measured on this branch by putting the old condition back: this case 30.1 s
    // red and the one below it 30.3 s red, against 0.25 s each and green.
    const board = await standIn(banner('bound:      127.0.0.1:1', 'watchdog:   off'));
    assert.ok(board.port > 0);
    assert.doesNotMatch(board.getStdout(), /sessions:/);
  });

  it('and with nothing after the first line whatsoever', async () => {
    const board = await standIn(banner());
    assert.ok(board.port > 0);
  });
});

describe('a line a test reads is a line the test waited for (T-0352)', () => {
  it('waitForStdout returns the match once the line arrives', async () => {
    const board = await standIn({ ...banner(...TODAYS_LINES), FAKE_LATE: 'verdict:    ready' });

    // Read straight away it is not there — which is what makes the wait below a
    // wait and not a dressed-up read of something already present (T-0182).
    assert.doesNotMatch(board.getStdout(), /^verdict:/m, 'the late line was already there; the case proves nothing');

    const [line] = await board.waitForStdout(/^verdict:.*$/m);
    assert.match(line, /ready/);
  });

  it('and it fails, naming the pattern, when the line never comes', async () => {
    const board = await standIn(banner(...TODAYS_LINES));
    await assert.rejects(
      () => board.waitForStdout(/^verdict:.*$/m, 300),
      /timed out after 300ms waiting for .*verdict/
    );
  });
});

describe('a negative claim about the output waits for the output to end (T-0352)', () => {
  it('drained() resolves with everything the board wrote, and resolves again after', async () => {
    const board = await standIn({ ...banner(...TODAYS_LINES), FAKE_LATE: 'verdict:    ready' });
    await board.waitForStdout(/^verdict:/m);

    await board.stop();
    await board.drained();
    const whole = board.getStdout();
    for (const line of TODAYS_LINES) assert.ok(whole.includes(line), `${line} is missing from the drained output`);

    // Called again, long after 'close' has fired. A `drained()` that subscribed
    // on demand would wait here for an event that is already behind it, and this
    // case would end at the runner's own timeout rather than on the next line.
    await board.drained();
    assert.strictEqual(board.getStdout(), whole, 'nothing arrived after the stream ended');
  });

  it('so a line the board never printed is provably absent, with no line named to anchor it', async () => {
    const board = await standIn(banner(...TODAYS_LINES));
    await board.stop();
    await board.drained();
    // The shape tests/model-client.test.js needs for `model:`, which is printed
    // after every other line and so has nothing after it to wait for.
    assert.doesNotMatch(board.getStdout(), /^model:/m);
  });
});
