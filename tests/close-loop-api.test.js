'use strict';

// Integration tests for closing a task from the board (T-0148): GET /api/git/:id,
// POST /api/task/:id/done and POST /api/task/:id/remove-worktree.
//
// Every git scenario runs on a throwaway repository this file creates under the
// OS temp directory — no git command here touches the real repository — and each
// test spawns a real `node server/server.js` against it.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Bounded, so no request here can hang the run (T-0124).
const { fetch } = require('./helpers/bounded.js');
const { readJson, answerOf } = require('./helpers/response.js');
const { startBoard } = require('./helpers/board.js');
const { parseBacklog, reworkRound } = require('../server/parser.js');
const { removeTree } = require('./helpers/rm.js');
const { tempDir } = require('./helpers/tmp.js');
const timing = require('./helpers/timing.js');

function git(args, cwd) {
  // Timed, because this file's fixtures are ten git processes each and the
  // board answers /api/git/:id with four more: whether this file's tests grow
  // faster than the suite is a question about what a git process costs on this
  // machine, not about anything briefboard computes (T-0272).
  const at = timing.now();
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  timing.record('git', { ms: timing.now() - at, what: args[0] });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function backlog() {
  return [
    '# Backlog\n',
    '## T-0013 · Major · A task still being worked on',
    '- type: feature',
    '- status: in_progress',
    '- created: 2026-01-01 00:00:00',
    '- closed: —',
    '- briefs: T-0013-01',
    '',
    '## T-0014 · Major · Submitted for review',
    '- type: feature',
    '- status: review',
    '- created: 2026-01-01 00:00:00',
    '- closed: —',
    '- briefs: T-0014-01',
    '',
    'The worker is done with it.',
    '',
    '## T-0015 · Major · Accepted already',
    '- type: feature',
    '- status: done',
    '- created: 2026-01-01 00:00:00',
    '- closed: 2026-01-02 00:00:00',
    '- briefs: T-0015-01',
    '',
  ].join('\n');
}

const activeServers = [];
const activeRoots = [];

// A project that is also a git repository with one commit on `main`, and
// .briefboard/ ignored exactly as in a real project.
function makeProject() {
  const root = fs.realpathSync(tempDir('briefboard-close-loop-'));
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), backlog());
  fs.writeFileSync(path.join(root, '.gitignore'), '.briefboard/\n');
  git(['init'], root);
  git(['config', 'user.email', 'test@briefboard.invalid'], root);
  git(['config', 'user.name', 'briefboard test'], root);
  git(['config', 'commit.gpgsign', 'false'], root);
  git(['add', '.gitignore', 'doc/backlog.md'], root);
  git(['commit', '-m', 'init'], root);
  // Not `git init -b main`: that flag is younger than some of the git versions
  // this suite may meet, and the branch name is asserted below.
  git(['branch', '-M', 'main'], root);
  return root;
}

// The same project without `git init`: a briefboard project that is not a git
// working tree, which is a legitimate one and has to stay usable (T-0389).
function makeBareProject() {
  const root = fs.realpathSync(tempDir('briefboard-close-loop-bare-'));
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'doc', 'backlog.md'), backlog());
  return root;
}

function worktreePath(root, id) {
  return path.join(root, '.briefboard', 'worktrees', id);
}

// What the board's own runner leaves behind: a branch `task/T-NNNN` with work on
// it, checked out in .briefboard/worktrees/T-NNNN.
function makeWorkerBranch(root, id, branch = `task/${id}`) {
  const wt = worktreePath(root, id);
  git(['worktree', 'add', '-b', branch, wt, 'HEAD'], root);
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'the work\n');
  git(['add', 'feature.txt'], wt);
  git(['commit', '-m', `${id}: the work`], wt);
  return wt;
}

function mergeBranch(root, branch) {
  git(['merge', '--no-ff', '-m', `merge ${branch}`, branch], root);
}

function branches(root) {
  return git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], root).split('\n');
}

function taskIn(root, id) {
  const text = fs.readFileSync(path.join(root, 'doc', 'backlog.md'), 'utf8');
  return parseBacklog(text).find((t) => t.id === id);
}

async function startServer(root, extraEnv = {}) {
  const server = await startBoard(root, extraEnv);
  activeServers.push(server);
  return server;
}

afterEach(async () => {
  while (activeServers.length) await activeServers.pop().stop();
  while (activeRoots.length) await removeTree(activeRoots.pop());
});

function gitState(server, id) {
  return fetch(server.baseUrl + `/api/git/${id}`);
}

function post(server, id, action) {
  return fetch(server.baseUrl + `/api/task/${id}/${action}`, { method: 'POST' });
}

// ---------- reading the state ----------

describe('GET /api/git/:id', () => {
  it('reports no branch for a task nobody branched for', async () => {
    const server = await startServer(makeProject());
    const data = await readJson(await gitState(server, 'T-0014'));
    assert.strictEqual(data.git, 'ok', answerOf(data));
    assert.strictEqual(data.branch, null, answerOf(data));
    assert.deepStrictEqual(data.branches, [], answerOf(data));
    assert.strictEqual(data.merged, null, answerOf(data));
    assert.strictEqual(data.worktree, null, answerOf(data));
  });

  it('sees an unmerged branch and names the branch HEAD is on', async () => {
    const root = makeProject();
    makeWorkerBranch(root, 'T-0014');
    const server = await startServer(root);
    const data = await readJson(await gitState(server, 'T-0014'));
    assert.strictEqual(data.branch, 'task/T-0014', answerOf(data));
    assert.strictEqual(data.merged, false, answerOf(data));
    assert.strictEqual(data.head, 'main', answerOf(data));
    assert.strictEqual(data.worktreeClean, true, answerOf(data));
  });

  it('sees the merge as soon as it happens, with no restart and no board write', async () => {
    const root = makeProject();
    makeWorkerBranch(root, 'T-0014');
    const server = await startServer(root);
    const before = await readJson(await gitState(server, 'T-0014'));
    assert.strictEqual(before.merged, false, answerOf(before));
    mergeBranch(root, 'task/T-0014');
    const after = await readJson(await gitState(server, 'T-0014'));
    assert.strictEqual(after.merged, true, answerOf(after));
  });

  it('finds a branch named task/T-NNNN-slug, the spelling a hand-run worker uses', async () => {
    const root = makeProject();
    makeWorkerBranch(root, 'T-0014', 'task/T-0014-close-the-loop');
    const server = await startServer(root);
    const data = await readJson(await gitState(server, 'T-0014'));
    assert.strictEqual(data.branch, 'task/T-0014-close-the-loop', answerOf(data));
  });

  it('refuses to pick between two branches of the same task', async () => {
    const root = makeProject();
    makeWorkerBranch(root, 'T-0014', 'task/T-0014');
    git(['branch', 'task/T-0014-v2', 'task/T-0014'], root);
    const server = await startServer(root);
    const data = await readJson(await gitState(server, 'T-0014'));
    assert.strictEqual(data.branch, null, answerOf(data));
    assert.strictEqual(data.merged, null, answerOf(data));
    assert.deepStrictEqual(data.branches.sort(), ['task/T-0014', 'task/T-0014-v2'], answerOf(data));
  });

  it('calls uncommitted changes in the worktree what they are', async () => {
    const root = makeProject();
    const wt = makeWorkerBranch(root, 'T-0014');
    fs.writeFileSync(path.join(wt, 'scratch.txt'), 'not committed\n');
    const server = await startServer(root);
    const data = await readJson(await gitState(server, 'T-0014'));
    assert.strictEqual(data.worktreeClean, false, answerOf(data));
  });

  it('says the project is not a git working tree instead of failing', async () => {
    const server = await startServer(makeBareProject());
    const data = await readJson(await gitState(server, 'T-0014'));
    assert.strictEqual(data.git, 'not-a-repo', answerOf(data));
  });

  it('is a read: POST is refused', async () => {
    const server = await startServer(makeProject());
    const res = await fetch(server.baseUrl + '/api/git/T-0014', { method: 'POST' });
    assert.strictEqual(res.status, 405);
  });
});

// ---------- accepting ----------

describe('POST /api/task/:id/done', () => {
  it('refuses while the branch is not merged, and leaves the backlog alone', async () => {
    const root = makeProject();
    makeWorkerBranch(root, 'T-0014');
    const server = await startServer(root);
    const res = await post(server, 'T-0014', 'done');
    const data = await readJson(res);
    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'not-merged', answerOf(data));
    assert.match(data.error, /task\/T-0014/, answerOf(data));
    assert.strictEqual(taskIn(root, 'T-0014').status, 'review');
  });

  it('accepts once the branch is merged and stamps closed', async () => {
    const root = makeProject();
    makeWorkerBranch(root, 'T-0014');
    mergeBranch(root, 'task/T-0014');
    const server = await startServer(root);
    const data = await readJson(await post(server, 'T-0014', 'done'));
    assert.strictEqual(data.status, 'done', answerOf(data));
    // What the acceptance rested on, in the answer (T-0389). This is the only
    // value that says a branch was verified, and the whole point of the field is
    // that the answers below say something else.
    assert.strictEqual(data.mergeCheck, 'merged', answerOf(data));
    const task = taskIn(root, 'T-0014');
    assert.strictEqual(task.status, 'done');
    assert.match(task.closed, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  // T-0348. Accepting is an exit from review, and stamping it is what makes the
  // record readable at all: `- reworked: 0` says "accepted the first time",
  // where an absent line is indistinguishable from a backlog written before the
  // field existed. Drop this stamp and the field records only the cards that
  // WERE sent back — the half nobody was ever in doubt about.
  it('stamps the round count it was accepted on, so 0 is a statement (T-0348)', async () => {
    const root = makeProject();
    makeWorkerBranch(root, 'T-0014');
    mergeBranch(root, 'task/T-0014');
    const server = await startServer(root);
    assert.strictEqual(taskIn(root, 'T-0014').reworked, null, 'nothing recorded before it moves');

    await readJson(await post(server, 'T-0014', 'done'));

    assert.strictEqual(taskIn(root, 'T-0014').reworked, 0);
    assert.strictEqual(
      reworkRound(taskIn(root, 'T-0014')),
      1,
      'and a card accepted first time is on round 1, whatever its verdicts look like'
    );
  });

  it('accepts a task nobody branched for: there is nothing to check', async () => {
    const root = makeProject();
    const server = await startServer(root);
    const data = await readJson(await post(server, 'T-0014', 'done'));
    assert.strictEqual(data.status, 'done', answerOf(data));
    assert.strictEqual(data.mergeCheck, 'no-branch', answerOf(data));
  });

  it('accepts when two branches match: the ambiguity is the board\'s, not the human\'s', async () => {
    const root = makeProject();
    makeWorkerBranch(root, 'T-0014');
    git(['branch', 'task/T-0014-v2', 'task/T-0014'], root);
    const server = await startServer(root);
    const data = await readJson(await post(server, 'T-0014', 'done'));
    assert.strictEqual(data.status, 'done', answerOf(data));
    assert.strictEqual(data.mergeCheck, 'ambiguous-branch', answerOf(data));
  });

  // ---------- git could not be asked at all (T-0389) ----------
  //
  // `inspect()` reports `branch: null, merged: null` for every one of these, so
  // the gate that reads only `merged === false` was unreachable and all of them
  // were accepted with an answer indistinguishable from a verified merge. Which
  // of them accepts is the split: a project that HAS no git is a fact that will
  // read the same in a second's time, while a check that FAILED may not, and
  // `done` is terminal.

  it('accepts in a project that is not a git repository, and says no merge was checked', async () => {
    const root = makeBareProject();
    const server = await startServer(root);
    const data = await readJson(await post(server, 'T-0014', 'done'));
    assert.strictEqual(data.status, 'done', answerOf(data));
    // The board must stay usable for a project that keeps no git at all: a
    // refusal here would put `done` out of reach for the whole project.
    assert.strictEqual(data.mergeCheck, 'not-a-repo', answerOf(data));
    assert.strictEqual(taskIn(root, 'T-0014').status, 'done');
  });

  it('accepts with no git on the machine, and says no merge was checked', async () => {
    const root = makeProject();
    // Both spellings, because Windows environments carry `Path` and POSIX ones
    // `PATH`, and the board resolves `git` through whichever it is given. An
    // absent variable is not the same staging: with none at all the spawn falls
    // back to the parent process's own PATH and finds git after all (measured).
    const server = await startServer(root, { PATH: '', Path: '' });
    const state = await readJson(await gitState(server, 'T-0014'));
    assert.strictEqual(state.git, 'no-git', answerOf(state));

    const data = await readJson(await post(server, 'T-0014', 'done'));
    assert.strictEqual(data.status, 'done', answerOf(data));
    assert.strictEqual(data.mergeCheck, 'no-git', answerOf(data));
    assert.strictEqual(taskIn(root, 'T-0014').status, 'done');
  });

  it('refuses when git answered and the merge question did not, and not as `not-merged`', async () => {
    const root = makeProject();
    makeWorkerBranch(root, 'T-0014');
    // An unborn HEAD: the branch is there and has commits, and there is no HEAD
    // to compare it against, so `merge-base --is-ancestor` fails with 128 rather
    // than with the exit code that means "HEAD does not contain it". `merged`
    // stays null — which is what a task nobody branched for looks like — and the
    // card used to be accepted as merge-verified on it.
    git(['checkout', '--orphan', 'fresh'], root);
    const server = await startServer(root);
    const state = await readJson(await gitState(server, 'T-0014'));
    assert.strictEqual(state.git, 'ok', answerOf(state));
    assert.strictEqual(state.branch, 'task/T-0014', answerOf(state));
    assert.strictEqual(state.merged, null, answerOf(state));

    const res = await post(server, 'T-0014', 'done');
    const data = await readJson(res);
    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'check-failed', answerOf(data));
    // A caller that reads only `reason` must not be sent looking for a branch to
    // merge: nothing here says the branch is unmerged (PROTOCOL §3.6).
    assert.notStrictEqual(data.reason, 'not-merged', answerOf(data));
    assert.strictEqual(taskIn(root, 'T-0014').status, 'review', 'and the verdict is not recorded');
  });

  // T-0389, and the same shape as the T-0317 block below: no HTTP request in
  // this file can reach a `timeout`, because the board builds its git ops on the
  // real `git` and a staged one would spend the real INSPECT_BUDGET_MS — 14s of
  // the 20s a client here waits. What can be checked from here is that the
  // endpoint has words for the reason the layer under it really produces, and
  // that those words are not another refusal's. tests/merge-check.test.js
  // asserts the rule itself, over a state a real `inspect()` timed out into.
  describe('a merge check that never came back (T-0389)', () => {
    const table = () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');
      const block = /const ACCEPT_REFUSAL = \{[\s\S]*?\n\};/.exec(src);
      assert.ok(block, 'server.js must keep a table of what a refused acceptance is called');
      return new Function(`${block[0]}\nreturn ACCEPT_REFUSAL;`)();
    };

    it('is refused in words of its own, and they do not send anyone off to merge a branch', async () => {
      const { createGitOps } = require('../server/git.js');
      const { mergeCheck } = require('../server/closing.js');
      const project = tempDir('briefboard-accept-timeout-');
      fs.writeFileSync(path.join(project, 'for-each-ref'), 'setInterval(() => {}, 1000);\n');
      const state = await createGitOps({
        project,
        git: process.execPath,
        inspectBudgetMs: 50,
      }).inspect('T-0014');

      const check = mergeCheck(state);
      assert.strictEqual(check.accept, false, JSON.stringify(state));
      assert.strictEqual(check.reason, 'timeout', JSON.stringify(check));
      const say = table()[check.reason];
      assert.ok(say, `the endpoint answers a ${check.reason} with a fallback that says nothing`);
      const words = say(state);
      assert.match(words, /did not answer/i);
      // The message a `not-merged` gets is "merge it first", and there is no
      // branch here to merge: nobody managed to ask.
      assert.doesNotMatch(words, /merge it first/i, 'git said nothing; it did not say no');
    });
  });

  it('refuses a task that is not in review', async () => {
    const root = makeProject();
    const server = await startServer(root);
    const res = await post(server, 'T-0013', 'done');
    const data = await readJson(res);
    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(taskIn(root, 'T-0013').status, 'in_progress');
  });

  it('answers 404 for an id the backlog does not have', async () => {
    const server = await startServer(makeProject());
    const res = await post(server, 'T-0099', 'done');
    assert.strictEqual(res.status, 404);
  });

  it('is a write: GET is refused and a cross-origin POST is rejected', async () => {
    const root = makeProject();
    const server = await startServer(root);
    assert.strictEqual((await fetch(server.baseUrl + '/api/task/T-0014/done')).status, 405);
    const cross = await fetch(server.baseUrl + '/api/task/T-0014/done', {
      method: 'POST',
      headers: { Origin: 'http://evil.example' },
    });
    assert.strictEqual(cross.status, 403);
    assert.strictEqual(taskIn(root, 'T-0014').status, 'review');
  });
});

// ---------- cleaning up ----------

describe('POST /api/task/:id/remove-worktree', () => {
  it('removes the worktree once the branch is merged and the tree is clean', async () => {
    const root = makeProject();
    const wt = makeWorkerBranch(root, 'T-0014');
    mergeBranch(root, 'task/T-0014');
    const server = await startServer(root);
    const data = await readJson(await post(server, 'T-0014', 'remove-worktree'));
    assert.strictEqual(data.ok, true, answerOf(data));
    assert.strictEqual(fs.existsSync(wt), false, 'the directory is gone');
    // The branch and its commits are not the board's to delete.
    assert.ok(branches(root).includes('task/T-0014'), 'the branch is still there');
  });

  it('cleans up after an accepted task too, which is when it is usually wanted', async () => {
    const root = makeProject();
    const wt = makeWorkerBranch(root, 'T-0015');
    mergeBranch(root, 'task/T-0015');
    const server = await startServer(root);
    const data = await readJson(await post(server, 'T-0015', 'remove-worktree'));
    assert.strictEqual(data.ok, true, answerOf(data));
    assert.strictEqual(fs.existsSync(wt), false);
  });

  it('refuses an unmerged branch with the reason, and keeps the directory', async () => {
    const root = makeProject();
    const wt = makeWorkerBranch(root, 'T-0014');
    const server = await startServer(root);
    const res = await post(server, 'T-0014', 'remove-worktree');
    const data = await readJson(res);
    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'not-merged', answerOf(data));
    assert.strictEqual(fs.existsSync(wt), true, 'nothing was deleted');
  });

  it('refuses uncommitted changes rather than forcing them away', async () => {
    const root = makeProject();
    const wt = makeWorkerBranch(root, 'T-0014');
    mergeBranch(root, 'task/T-0014');
    fs.writeFileSync(path.join(wt, 'scratch.txt'), 'never committed\n');
    const server = await startServer(root);
    const res = await post(server, 'T-0014', 'remove-worktree');
    const data = await readJson(res);
    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'dirty', answerOf(data));
    assert.strictEqual(fs.readFileSync(path.join(wt, 'scratch.txt'), 'utf8'), 'never committed\n');
  });

  it('will not guess between two branches when it is about to delete', async () => {
    const root = makeProject();
    const wt = makeWorkerBranch(root, 'T-0014');
    mergeBranch(root, 'task/T-0014');
    git(['branch', 'task/T-0014-v2', 'task/T-0014'], root);
    const server = await startServer(root);
    const res = await post(server, 'T-0014', 'remove-worktree');
    const data = await readJson(res);
    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'ambiguous-branch', answerOf(data));
    assert.strictEqual(fs.existsSync(wt), true);
  });

  it('refuses while the task is still in progress: that directory is the work', async () => {
    const root = makeProject();
    const wt = makeWorkerBranch(root, 'T-0013');
    mergeBranch(root, 'task/T-0013');
    const server = await startServer(root);
    const res = await post(server, 'T-0013', 'remove-worktree');
    const data = await readJson(res);
    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'bad-status', answerOf(data));
    assert.strictEqual(fs.existsSync(wt), true);
  });

  it('answers 404 when there is no worktree left to remove', async () => {
    const root = makeProject();
    const server = await startServer(root);
    const res = await post(server, 'T-0014', 'remove-worktree');
    const data = await readJson(res);
    assert.strictEqual(res.status, 404, answerOf(data));
    assert.strictEqual(data.reason, 'no-worktree', answerOf(data));
  });

  // T-0317. The endpoint translates `removeWorktree`'s reason into words, and it
  // had no words for `timeout`: a git call that never came back arrived as "the
  // worktree was not removed" — the fallback — while the card's own fallback
  // said git refused. It refused nothing.
  //
  // The reason is not typed in here: it is produced, by a git that never answers,
  // so what is checked is that the endpoint has words for what the layer under it
  // actually returns. The table is read out of server/server.js because that file
  // is a program and not a module — requiring it starts a board — and no HTTP
  // request in this file can reach a timeout, since the board builds its git ops
  // on the real `git`.
  describe('a git call that never came back (T-0317)', () => {
    const table = () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');
      const block = /const REMOVE_REFUSAL = \{[\s\S]*?\n\};/.exec(src);
      assert.ok(block, 'server.js must keep a table of what a refused removal is called');
      return new Function(`${block[0]}\nreturn REMOVE_REFUSAL;`)();
    };

    // A `git` that is node, in a project whose `for-each-ref` is a script that
    // never exits — the fixture tests/git-budget.test.js is built on (T-0312).
    async function refusedRemoval() {
      const { createGitOps } = require('../server/git.js');
      const project = tempDir('briefboard-remove-timeout-');
      fs.writeFileSync(path.join(project, 'for-each-ref'), 'setInterval(() => {}, 1000);\n');
      return createGitOps({ project, git: process.execPath, removeBudgetMs: 50 }).removeWorktree('T-0014');
    }

    it('is a reason the endpoint has words for, and they are not a refusal', async () => {
      const result = await refusedRemoval();
      assert.strictEqual(result.reason, 'timeout', JSON.stringify(result));
      const words = table()[result.reason];
      assert.ok(words, `the endpoint answers a ${result.reason} with a fallback that says nothing`);
      assert.match(words, /did not answer/i);
      assert.doesNotMatch(words, /refus/i, 'git said nothing; it did not say no');
    });

    it('and the detail it comes with names the outstanding call', async () => {
      const result = await refusedRemoval();
      assert.match(result.detail, /git for-each-ref did not answer in \d+ms/, JSON.stringify(result));
    });
  });

  it('refuses while a session is running: the review session reads that tree', async () => {
    const root = makeProject();
    const wt = makeWorkerBranch(root, 'T-0014');
    mergeBranch(root, 'task/T-0014');
    const server = await startServer(root, {
      BRIEFBOARD_ORCHESTRATOR_CMD: `"${process.execPath}" -e "setTimeout(()=>{}, 30000)"`,
    });
    const started = await readJson(await post(server, 'T-0014', 'review'));
    assert.strictEqual(started.session, 'started', answerOf(started));
    const res = await post(server, 'T-0014', 'remove-worktree');
    const data = await readJson(res);
    assert.strictEqual(res.status, 409, answerOf(data));
    assert.strictEqual(data.reason, 'session-running', answerOf(data));
    assert.strictEqual(fs.existsSync(wt), true);
  });
});
