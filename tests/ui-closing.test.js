'use strict';

// What the card offers once the work is submitted (T-0148, after T-0117): the
// state git reports, the merge line to copy, and the two actions the board may
// perform — accept the task and remove the worktree.
//
// Same mechanics as tests/ui-session.test.js: the shared harness runs the real
// ui/index.html script in a Node `vm` against a fake DOM. That DOM answers
// querySelector with a memoised element rather than parsing markup, so the block
// painted into [data-closing] is read from that element, not from
// overlay.innerHTML.
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadUiScript, createSandbox, runInSandbox } = require('./helpers/ui-harness.js');
// The rule the page quotes and cannot import: server/closing.js is CommonJS and
// the page is a browser document, but this file is Node and can hold the copy
// against the original (T-0401, the last section below).
const { mergeCheck } = require('../server/closing.js');

const UI_SRC = loadUiScript();

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function taskSrc(status, id = 'T-0001') {
  return (
    `{ id: '${id}', type: 'feature', status: '${status}', priority: 'Major', created: '2026-01-01',` +
    " closed: '', briefs: [], depends: [], blockedBy: [], awaitingAnswer: false," +
    " title: 'Submitted', description: 'Done.' }"
  );
}

const MERGED = {
  git: 'ok',
  head: 'main',
  branch: 'task/T-0001',
  branches: ['task/T-0001'],
  merged: true,
  worktree: 'C:\\proj\\.briefboard\\worktrees\\T-0001',
  worktreeClean: true,
};
const UNMERGED = { ...MERGED, merged: false };

// Answers /api/git with `state` and the two writing endpoints with whatever the
// scenario asked for; records every request.
function boardFetch(cfg) {
  const c = cfg || {};
  const calls = [];
  const answer = (status, body) =>
    Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
  const fn = function (url, init) {
    calls.push({ url, init });
    if (/^\/api\/git\//.test(url)) return answer(200, c.state || { git: 'ok', branches: [] });
    // The board asks for these on start-up and rebuilds sessionsById from the
    // answer, so a record only assigned in the sandbox would be wiped by it.
    if (url === '/api/sessions') return answer(200, { sessions: c.sessions || [], costs: {} });
    if (/\/done$/.test(url)) return answer(c.doneStatus || 200, c.doneBody || { ok: true });
    if (/\/remove-worktree$/.test(url)) return answer(c.removeStatus || 200, c.removeBody || { ok: true });
    if (/\/rework$/.test(url)) {
      return answer(c.reworkStatus || 200, c.reworkBody || { ok: true, id: 'T-0001', status: 'in_progress', round: 2, session: 'started' });
    }
    return answer(200, { tasks: [], sessions: c.sessionsMeta });
  };
  fn.calls = calls;
  return fn;
}

/**
 * Opens the dialog of one task and returns a live view of the closing block:
 * `probe()` reads it after the /api/git answer has been applied, and `click()`
 * presses one of its buttons.
 */
function dialog({
  status = 'review',
  state = MERGED,
  session = null,
  clipboard = false,
  cfg = {},
  lang = 'en',
  sessionsConfigured = { enabled: true, worker: true },
} = {}) {
  const meta = {
    enabled: true,
    worker: true,
    orchestrator: false,
    profiles: [],
    profileUsedBy: {},
    ...sessionsConfigured,
  };
  const sandbox = createSandbox({
    fetch: boardFetch({ state, sessions: session ? [session] : [], sessionsMeta: meta, ...cfg }),
  });
  if (clipboard) {
    sandbox.clipboardWrites = [];
    sandbox.navigator = {
      clipboard: {
        writeText: (text) => {
          sandbox.clipboardWrites.push(text);
          return Promise.resolve();
        },
      },
    };
  }
  runInSandbox(
    UI_SRC,
    sandbox,
    `(function () {
      tasks = [${taskSrc(status)}];
      sessionsById = new Map(${session ? `[['T-0001', ${JSON.stringify(session)}]]` : '[]'});
      lang = '${lang}';
      sessionsConfigured = ${JSON.stringify(meta)};
      openTask('T-0001');
      var overlay = modals[modals.length - 1];
      var box = overlay.querySelector('[data-closing]');
      updateCard = function (status, running) {
        tasks = [{ ...overlay._task, status: status, description: 'Report updated.' }];
        sessionsById = running ? new Map([['T-0001', { id: 'T-0001', status: 'running' }]]) : new Map();
        refreshOpenTaskState();
        refreshOpenTaskSessions();
      };
      field = function (selector) { return overlay.querySelector(selector); };
      probe = function () {
        function slot(sel) { var el = box.querySelector(sel); return el ? el.textContent : null; }
        return {
          html: box.innerHTML,
          dialogHtml: overlay.innerHTML,
          branch: slot('[data-closing-branch]'),
          worktree: slot('[data-closing-worktree]'),
          command: slot('[data-closing-command]'),
        };
      };
      click = function (name) { return box.querySelector('[data-closing-' + name + ']').dispatch('click'); };
      setDisabled = function (name, value) { box.querySelector('[data-closing-' + name + ']').disabled = value; };
    })()`
  );
  return sandbox;
}

// ---------- what the block shows ----------

describe('the closing block asks git and shows what it answered', () => {
  it('asks /api/git for the task whose card was opened', async () => {
    const sandbox = dialog({});
    await flush();
    const asked = sandbox.fetch.calls.map((c) => c.url);
    assert.ok(asked.includes('/api/git/T-0001'), `asked: ${asked.join(', ')}`);
  });

  it('an unmerged branch: the state, the merge line, and both actions refused with a reason', async () => {
    const sandbox = dialog({ state: UNMERGED });
    await flush();
    const view = sandbox.probe();
    assert.ok(view.html.includes('not merged into main'), view.html);
    assert.strictEqual(view.command, 'git merge --no-ff task/T-0001');
    assert.ok(/data-closing-accept disabled/.test(view.html), view.html);
    assert.ok(/data-closing-remove disabled/.test(view.html), view.html);
    // Refused, and saying why — a disabled control that stays silent is the
    // thing T-0121 and T-0144 ruled out.
    assert.ok(view.html.includes('the branch is not merged'), view.html);
  });

  it('a merged branch: no merge line, and both actions offered', async () => {
    const sandbox = dialog({ state: MERGED });
    await flush();
    const view = sandbox.probe();
    assert.ok(view.html.includes('merged into main'), view.html);
    assert.ok(!view.html.includes('data-closing-command'), 'nothing left to merge, so no command');
    assert.ok(/data-closing-accept(?! disabled)/.test(view.html), view.html);
    assert.ok(/data-closing-remove(?! disabled)/.test(view.html), view.html);
  });

  it('names the branch and the worktree git reported', async () => {
    const sandbox = dialog({ state: UNMERGED });
    await flush();
    const view = sandbox.probe();
    assert.strictEqual(view.branch, 'task/T-0001');
    assert.strictEqual(view.worktree, 'C:\\proj\\.briefboard\\worktrees\\T-0001');
  });

  it('shows a path containing markup verbatim, and never as markup', async () => {
    const nasty = 'C:\\wt\\<img src=x onerror="alert(1)">&<b>T-0001</b>';
    const sandbox = dialog({ state: { ...MERGED, worktree: nasty } });
    await flush();
    const view = sandbox.probe();
    assert.strictEqual(view.worktree, nasty);
    assert.ok(!view.html.includes('<img'), view.html);
  });

  it('a task with no branch is accepted anyway: there is nothing to check', async () => {
    const sandbox = dialog({ state: { git: 'ok', branches: [], branch: null, merged: null, worktree: null } });
    await flush();
    const view = sandbox.probe();
    assert.ok(view.html.includes('no branch for this task'), view.html);
    assert.ok(/data-closing-accept(?! disabled)/.test(view.html), view.html);
    assert.ok(!view.html.includes('data-closing-remove'), 'nothing to remove');
  });

  it('two matching branches: the accept stands, the removal does not', async () => {
    const sandbox = dialog({
      state: { ...MERGED, branch: null, merged: null, branches: ['task/T-0001', 'task/T-0001-v2'] },
    });
    await flush();
    const view = sandbox.probe();
    assert.ok(view.html.includes('2 branches match'), view.html);
    assert.ok(/data-closing-accept(?! disabled)/.test(view.html), view.html);
    assert.ok(/data-closing-remove disabled/.test(view.html), view.html);
    assert.ok(view.html.includes('cannot tell which branch'), view.html);
  });

  it('uncommitted changes block the removal by name', async () => {
    const sandbox = dialog({ state: { ...MERGED, worktreeClean: false } });
    await flush();
    const view = sandbox.probe();
    assert.ok(/data-closing-remove disabled/.test(view.html), view.html);
    assert.ok(view.html.includes('uncommitted changes'), view.html);
  });

  it('a running session blocks the removal: it is working in that directory', async () => {
    const sandbox = dialog({
      state: MERGED,
      session: { id: 'T-0001', kind: 'worker', status: 'running' },
    });
    await flush();
    const view = sandbox.probe();
    assert.ok(/data-closing-remove disabled/.test(view.html), view.html);
    assert.ok(view.html.includes('session is running'), view.html);
  });

  it('git that cannot be read is said out loud, and no action is offered', async () => {
    const sandbox = dialog({ state: { git: 'no-git', branches: [] } });
    await flush();
    const view = sandbox.probe();
    assert.ok(view.html.includes('git is not available'), view.html);
    assert.ok(!view.html.includes('data-closing-remove'), view.html);
  });

  it('an accepted task keeps only the cleanup, and nothing at all once it is done', async () => {
    const accepted = dialog({ status: 'done', state: MERGED });
    await flush();
    const withWorktree = accepted.probe();
    assert.ok(withWorktree.html.includes('data-closing-remove'), withWorktree.html);
    assert.ok(!withWorktree.html.includes('data-closing-accept'), withWorktree.html);

    const cleaned = dialog({ status: 'done', state: { ...MERGED, worktree: null, worktreeClean: null } });
    await flush();
    assert.strictEqual(cleaned.probe().html, '', 'nothing left to say');
  });

  it('is not drawn at all before the work is submitted', async () => {
    const sandbox = dialog({ status: 'in_progress' });
    await flush();
    assert.ok(!sandbox.probe().dialogHtml.includes('data-closing'), 'no block, and no git call');
    assert.ok(!sandbox.fetch.calls.some((c) => /^\/api\/git\//.test(c.url)));
  });
});

// ---------- the actions ----------

describe('accepting and cleaning up from the card', () => {
  it('accepts only after the confirmation, then re-reads git', async () => {
    const sandbox = dialog({ state: MERGED });
    await flush();
    sandbox.confirmReturn = false;
    await sandbox.click('accept');
    assert.ok(!sandbox.fetch.calls.some((c) => /\/done$/.test(c.url)), 'refused confirmation posts nothing');

    sandbox.confirmReturn = true;
    await sandbox.click('accept');
    await flush();
    const done = sandbox.fetch.calls.filter((c) => /\/done$/.test(c.url));
    assert.strictEqual(done.length, 1, 'exactly one write');
    assert.strictEqual(done[0].init.method, 'POST');
    assert.ok(sandbox.confirmCalls[sandbox.confirmCalls.length - 1].includes('final'), sandbox.confirmCalls.join('|'));
  });

  it('after accepting, the card offers the cleanup and no longer offers the accept', async () => {
    const sandbox = dialog({ state: MERGED });
    await flush();
    await sandbox.click('accept');
    await flush();
    await flush();
    const view = sandbox.probe();
    assert.ok(view.html.includes('data-closing-remove'), view.html);
    assert.ok(!view.html.includes('data-closing-accept'), view.html);
  });

  it('a refused accept says which reason the server gave', async () => {
    const sandbox = dialog({
      state: MERGED,
      cfg: { doneStatus: 409, doneBody: { error: 'no', reason: 'not-merged' } },
    });
    await flush();
    await sandbox.click('accept');
    await flush();
    assert.ok(
      sandbox.alertCalls.some((m) => m.includes('the branch is not merged')),
      sandbox.alertCalls.join('|')
    );
  });

  it('removes the worktree after its own confirmation, and re-reads git afterwards', async () => {
    const sandbox = dialog({ state: MERGED });
    await flush();
    const before = sandbox.fetch.calls.filter((c) => /^\/api\/git\//.test(c.url)).length;
    await sandbox.click('remove');
    await flush();
    const posts = sandbox.fetch.calls.filter((c) => /\/remove-worktree$/.test(c.url));
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].init.method, 'POST');
    assert.ok(sandbox.confirmCalls.join('|').includes('branch and every commit on it stay'));
    const after = sandbox.fetch.calls.filter((c) => /^\/api\/git\//.test(c.url)).length;
    assert.strictEqual(after, before + 1, 'the block re-reads git after the removal');
  });

  it('a refused removal names the reason in the board\'s own words', async () => {
    const sandbox = dialog({
      state: MERGED,
      cfg: { removeStatus: 409, removeBody: { error: 'no', reason: 'dirty' } },
    });
    await flush();
    await sandbox.click('remove');
    await flush();
    assert.ok(
      sandbox.alertCalls.some((m) => m.includes('uncommitted changes')),
      sandbox.alertCalls.join('|')
    );
  });

  // T-0317. `timeout` is what removeWorktree() answers when a git call in either
  // phase never came back (T-0312, T-0316). The map had no key for it, so the
  // card fell back to "Failed to remove the worktree" — git refusing — and the
  // detail, the only text that names WHICH call is outstanding, was dropped.
  // What is asserted here is the alert the person reads, not the JSON.
  const TIMED_OUT = {
    error: 'git did not answer',
    reason: 'timeout',
    detail: 'git worktree did not answer in 20000ms',
  };

  it('a removal that git never answered is not reported as a refusal (T-0317)', async () => {
    const sandbox = dialog({
      state: MERGED,
      cfg: { removeStatus: 409, removeBody: TIMED_OUT },
    });
    await flush();
    await sandbox.click('remove');
    await flush();
    const said = sandbox.alertCalls.join('|');
    assert.ok(said.includes('git did not answer'), said);
    assert.ok(
      !said.includes('Failed to remove the worktree'),
      `git said nothing; the card must not report a refusal: ${said}`
    );
  });

  it('and names the git call that is still outstanding (T-0317)', async () => {
    const sandbox = dialog({
      state: MERGED,
      cfg: { removeStatus: 409, removeBody: TIMED_OUT },
    });
    await flush();
    await sandbox.click('remove');
    await flush();
    const said = sandbox.alertCalls.join('|');
    assert.ok(said.includes('git worktree did not answer in 20000ms'), said);
  });

  it('the same refusal reads in the language the board is in (T-0317)', async () => {
    const sandbox = dialog({
      state: MERGED,
      lang: 'ru',
      cfg: { removeStatus: 409, removeBody: TIMED_OUT },
    });
    await flush();
    await sandbox.click('remove');
    await flush();
    const said = sandbox.alertCalls.join('|');
    assert.ok(said.includes('git не ответил'), said);
    // The detail is git's own wording and is not translated — it names a call.
    assert.ok(said.includes('git worktree did not answer in 20000ms'), said);
  });

  // Every other reason's detail is a branch name or a path the block already
  // shows, so it stays out of the alert: this is the one that adds something.
  it('a refusal that is not a timeout is unchanged by that (T-0317)', async () => {
    const sandbox = dialog({
      state: MERGED,
      cfg: {
        removeStatus: 409,
        removeBody: { error: 'no', reason: 'dirty', detail: 'C:\\proj\\.briefboard\\worktrees\\T-0001' },
      },
    });
    await flush();
    await sandbox.click('remove');
    await flush();
    const said = sandbox.alertCalls.join('|');
    assert.ok(said.includes('uncommitted changes'), said);
    assert.ok(!said.includes('.briefboard'), said);
  });

  it('a disabled action does nothing when it is clicked anyway', async () => {
    const sandbox = dialog({ state: UNMERGED });
    await flush();
    sandbox.setDisabled('accept', true);
    await sandbox.click('accept');
    assert.ok(!sandbox.fetch.calls.some((c) => /\/done$/.test(c.url)));
  });

  it('"check again" is what sees the merge that happened in the terminal', async () => {
    const sandbox = dialog({ state: UNMERGED });
    await flush();
    assert.ok(sandbox.probe().html.includes('not merged'));
    await sandbox.click('recheck');
    await flush();
    const asked = sandbox.fetch.calls.filter((c) => /^\/api\/git\//.test(c.url));
    assert.strictEqual(asked.length, 2, 'git is read again, and only when asked');
  });

  it('the merge line can be copied where the browser allows it', async () => {
    const sandbox = dialog({ state: UNMERGED, clipboard: true });
    await flush();
    assert.ok(sandbox.probe().html.includes('data-closing-copy'));
    await sandbox.click('copy');
    await flush();
    assert.deepStrictEqual(sandbox.clipboardWrites, ['git merge --no-ff task/T-0001']);
  });

  it('offers no copy button where there is no clipboard to copy to', async () => {
    const sandbox = dialog({ state: UNMERGED });
    await flush();
    assert.ok(!sandbox.probe().html.includes('data-closing-copy'), 'no control that would do nothing');
  });
});

// ---------- the promise the board must not make ----------

describe('the board never names the user\'s test command', () => {
  it('no interface string in any language contains one', () => {
    const sandbox = createSandbox({});
    const raw = runInSandbox(
      UI_SRC,
      sandbox,
      `(function () {
        var out = [];
        Object.keys(I18N).forEach(function (l) {
          Object.keys(I18N[l]).forEach(function (k) { out.push(I18N[l][k]); });
        });
        return out;
      })()`
    );
    const strings = JSON.parse(JSON.stringify(raw));
    // The board runs on Node; the project it serves may be anything, so any of
    // these in a hint would be an invention (the correction on T-0148).
    const invented = /\bnpm (test|run)\b|\byarn\b|\bpytest\b|\bcargo test\b|\bgo test\b|\bmvn\b/;
    for (const value of strings) {
      assert.ok(!invented.test(value), `an interface string names a test command: ${value}`);
    }
  });

  it('the closing strings are translated into all three languages', () => {
    const sandbox = createSandbox({});
    const raw = runInSandbox(
      UI_SRC,
      sandbox,
      `(function () {
        var keys = ['closing_title', 'closing_state_unmerged', 'closing_accept', 'closing_remove',
          'closing_accept_confirm', 'closing_accept_confirm_unchecked', 'closing_remove_confirm',
          'closing_why_dirty', 'closing_why_check_failed', 'closing_state_check_failed',
          'closing_note',
          'closing_recheck', 'closing_merge_hint'];
        var out = {};
        ['en', 'ru', 'ja'].forEach(function (l) {
          lang = l;
          out[l] = keys.map(function (k) { return t(k); });
        });
        return out;
      })()`
    );
    const result = JSON.parse(JSON.stringify(raw));
    for (const value of [...result.en, ...result.ru, ...result.ja]) {
      assert.ok(value && value.trim(), 'every closing string is filled in');
    }
    for (let i = 0; i < result.en.length; i++) {
      assert.notStrictEqual(result.ru[i], result.en[i], `ru[${i}] is translated, not borrowed`);
      assert.notStrictEqual(result.ja[i], result.en[i], `ja[${i}] is translated, not borrowed`);
    }
  });
});

// ---------- the other ending: back for another round (T-0329) ----------
//
// The board's half of the dispatch a returned card never had. What the UI owns
// is the offer and what it says afterwards; the transition, the branch rule and
// the rollback are the server's, and tests/worker-session-api covers them there.

describe('the rework action on a card in review', () => {
  it('is offered beside the accept, and only while the task is in review', async () => {
    const inReview = dialog({ state: MERGED });
    await flush();
    assert.ok(/data-closing-rework(?! disabled)/.test(inReview.probe().html), inReview.probe().html);

    const accepted = dialog({ status: 'done', state: MERGED });
    await flush();
    assert.ok(!accepted.probe().html.includes('data-closing-rework'), 'a finished task is not sent back');
  });

  it('is refused with its reason when the branch of the previous round is gone', async () => {
    const sandbox = dialog({
      state: { git: 'ok', branches: [], branch: null, merged: null, worktree: null },
    });
    await flush();
    const view = sandbox.probe();
    assert.ok(/data-closing-rework disabled/.test(view.html), view.html);
    assert.ok(view.html.includes('lose the previous round'), view.html);
    // The accept is untouched by that: a task nobody branched for is accepted as
    // it always was, and only the rework has something to lose.
    assert.ok(/data-closing-accept(?! disabled)/.test(view.html), view.html);
  });

  // The branch the runner uses is `task/T-NNNN` exactly. A worker's own
  // `task/T-NNNN-slug` beside it is not the branch a rework would check out, so
  // offering the action on it would offer exactly the loss it exists to prevent.
  it('a branch with a slug is not the branch the rework would reuse', async () => {
    const sandbox = dialog({
      state: { ...MERGED, branch: 'task/T-0001-slug', branches: ['task/T-0001-slug'] },
    });
    await flush();
    assert.ok(/data-closing-rework disabled/.test(sandbox.probe().html), sandbox.probe().html);
  });

  it('a session already running on the task blocks it', async () => {
    const sandbox = dialog({
      state: MERGED,
      session: { id: 'T-0001', kind: 'orchestrator', status: 'running' },
    });
    await flush();
    const view = sandbox.probe();
    assert.ok(/data-closing-rework disabled/.test(view.html), view.html);
    assert.ok(view.html.includes('already running'), view.html);
  });

  it('posts only after the confirmation, which says an agent will be started', async () => {
    const sandbox = dialog({ state: MERGED });
    await flush();
    sandbox.confirmReturn = false;
    await sandbox.click('rework');
    assert.ok(!sandbox.fetch.calls.some((c) => /\/rework$/.test(c.url)), 'refused confirmation posts nothing');

    sandbox.confirmReturn = true;
    await sandbox.click('rework');
    await flush();
    const posts = sandbox.fetch.calls.filter((c) => /\/rework$/.test(c.url));
    assert.strictEqual(posts.length, 1, 'exactly one write');
    assert.strictEqual(posts[0].url, '/api/task/T-0001/rework', 'the same endpoint the CLI posts to');
    assert.strictEqual(posts[0].init.method, 'POST');
    assert.ok(
      sandbox.confirmCalls[sandbox.confirmCalls.length - 1].includes('agent session'),
      sandbox.confirmCalls.join('|')
    );
  });

  // The board that starts no worker session still performs the transition, so
  // the question must not promise one — the rule the drop into In Progress
  // follows, for the same reason.
  it('with no worker command the question promises no session', async () => {
    const sandbox = dialog({ state: MERGED, sessionsConfigured: { enabled: true, worker: false } });
    await flush();
    sandbox.confirmReturn = false;
    await sandbox.click('rework');
    assert.ok(
      sandbox.confirmCalls[sandbox.confirmCalls.length - 1].includes('BRIEFBOARD_WORKER_CMD'),
      sandbox.confirmCalls.join('|')
    );
  });

  it('a card that was sent back stops offering the actions of a card in review', async () => {
    const sandbox = dialog({ state: MERGED });
    await flush();
    await sandbox.click('rework');
    await flush();
    await flush();
    assert.strictEqual(sandbox.probe().html, '', 'the block belongs to review and done, and this card is in neither');
  });

  it('a refusal names the reason the server gave, in the board\'s own words', async () => {
    const sandbox = dialog({
      state: MERGED,
      cfg: { reworkStatus: 409, reworkBody: { error: 'no', reason: 'no-branch' } },
    });
    await flush();
    await sandbox.click('rework');
    await flush();
    assert.ok(
      sandbox.alertCalls.some((m) => m.includes('lose the previous round')),
      sandbox.alertCalls.join('|')
    );
  });

  // T-0327's rule, on the action that inherits it: a 200 no longer means the card
  // stayed, and the reason is in a body the user never sees. The one thing that
  // differs is where it came back TO — `review`, not `ready` — so the message is
  // its own and not a reuse of the drop's.
  it('a dispatch that rolled back says so, and names Review as where the card is', async () => {
    for (const [language, expected] of [
      ['en', /^The session for T-0001 did not start: setup-failed\./],
      ['ru', /^Сессия по задаче T-0001 не запустилась: setup-failed\./],
      ['ja', /^タスク T-0001 のセッションは開始されませんでした: setup-failed。/],
    ]) {
      const sandbox = dialog({
        lang: language,
        state: MERGED,
        cfg: { reworkBody: { ok: true, id: 'T-0001', status: 'review', session: 'setup-failed', rolledBack: true } },
      });
      await flush();
      await sandbox.click('rework');
      await flush();
      assert.strictEqual(sandbox.alertCalls.length, 1, language);
      assert.match(sandbox.alertCalls[0], expected);
      assert.match(sandbox.alertCalls[0], /Review/, `${language}: where the card is now`);
      assert.match(sandbox.alertCalls[0], /(session log|логе сессии|セッションログ)/, language);
    }
  });

  // T-0390. The same `rolledBack: true`, and a different thing to say: the card
  // came back because a session on ANOTHER board holds it, so nothing was
  // dispatched from here and there is no log of this board's to send anyone to.
  // rework_rolled_back would have pointed at one, under a sentence promising that
  // nothing is running on the card while something is.
  it('a rollback caused by another board says that, and points at no log of ours', async () => {
    for (const [language, expected] of [
      ['en', /already running on T-0001 on ANOTHER board/],
      ['ru', /уже работает сессия агента на ДРУГОЙ доске/],
      ['ja', /別のボードのエージェントセッションがすでに実行中です/],
    ]) {
      const sandbox = dialog({
        lang: language,
        state: MERGED,
        cfg: {
          reworkBody: {
            ok: true,
            id: 'T-0001',
            status: 'review',
            session: 'already-running',
            rolledBack: true,
          },
        },
      });
      await flush();
      await sandbox.click('rework');
      await flush();
      assert.strictEqual(sandbox.alertCalls.length, 1, language);
      assert.match(sandbox.alertCalls[0], expected);
      assert.match(sandbox.alertCalls[0], /Review/, `${language}: where the card is now`);
      // The half that fails if the branch is dropped and the old message reused:
      // it names a session log this board never wrote.
      assert.doesNotMatch(
        sandbox.alertCalls[0],
        /(session log|логе сессии|セッションログ)/,
        `${language}: no log of ours to read`
      );
    }
  });

  it('a dispatch that reached a session says nothing', async () => {
    const sandbox = dialog({
      state: MERGED,
      cfg: { reworkBody: { ok: true, id: 'T-0001', status: 'in_progress', round: 2, session: 'started' } },
    });
    await flush();
    await sandbox.click('rework');
    await flush();
    assert.deepStrictEqual(sandbox.alertCalls, []);
  });

  it('the rework strings are translated into all three languages', () => {
    const sandbox = createSandbox({});
    const raw = runInSandbox(
      UI_SRC,
      sandbox,
      `(function () {
        var keys = ['closing_rework', 'closing_rework_confirm', 'closing_rework_confirm_no_session',
          'closing_rework_failed', 'closing_rework_refused', 'rework_rolled_back',
          'rework_taken_elsewhere', 'closing_why_no_branch', 'closing_why_running'];
        var out = {};
        ['en', 'ru', 'ja'].forEach(function (l) {
          lang = l;
          out[l] = keys.map(function (k) { return t(k); });
        });
        return out;
      })()`
    );
    const result = JSON.parse(JSON.stringify(raw));
    for (const value of [...result.en, ...result.ru, ...result.ja]) {
      assert.ok(value && value.trim(), 'every rework string is filled in');
    }
    for (let i = 0; i < result.en.length; i++) {
      assert.notStrictEqual(result.ru[i], result.en[i], `ru[${i}] is translated, not borrowed`);
      assert.notStrictEqual(result.ja[i], result.en[i], `ja[${i}] is translated, not borrowed`);
    }
  });
});

// ---------- the button says what the server says (T-0401) ----------
//
// `acceptBlocker()` blocked on one thing — a branch HEAD does not have — and
// returned "nothing blocks this" for everything else, so every state where git
// could NOT be asked was where the button was offered. Since T-0389 the server
// refuses two of those, and the click ended in a confirm about a terminal act
// that could not happen, then an alert.
//
// The rule is `mergeCheck()` in server/closing.js. The page cannot import it, so
// it carries a copy — and a copy is only worth what holds it to the original,
// which is what the first test below is.

/**
 * One state per branch of `mergeCheck()`, plus a failure class neither side has
 * heard of. Written out here rather than produced by `inspect()`: it is
 * tests/merge-check.test.js that runs a real git and proves these are the shapes
 * it reaches. What is asserted here is that two implementations answer the same
 * over the same input — which is not something an input can arrange by itself.
 */
const GIT_STATES = {
  'a merged branch': MERGED,
  'a branch HEAD does not have': UNMERGED,
  'no branch at all': { git: 'ok', head: 'main', branch: null, branches: [], merged: null },
  'two branches for one task': {
    ...MERGED,
    branch: null,
    merged: null,
    branches: ['task/T-0001', 'task/T-0001-v2'],
  },
  'no git on the machine': { git: 'no-git', branch: null, branches: [], merged: null },
  'a project that is not a working tree': { git: 'not-a-repo', branch: null, branches: [], merged: null },
  'a git call that never came back': {
    git: 'timeout',
    branch: null,
    branches: [],
    merged: null,
    detail: 'git for-each-ref did not answer in 14000ms',
  },
  'a merge question git left unanswered': { ...MERGED, merged: null },
  'a failure class nobody here has heard of': {
    git: 'gone-strange',
    branch: null,
    branches: [],
    merged: null,
  },
};

/**
 * The reason painted beside ONE action, and not beside another. The block puts
 * every refusal in the same `closing-why` class, so a test that searches the
 * whole markup for a phrase is answered by whichever action happens to carry it
 * — `removeBlocker()` says "not merged" for a state the accept refuses under a
 * different name, and that is the assertion passing for the wrong reason.
 */
function whyFor(html, action) {
  const m = new RegExp(`data-closing-${action}[^>]*>[^<]*</button><span class="closing-why">([^<]*)<`).exec(
    html
  );
  return m ? m[1] : null;
}

/** What the real page's `acceptBlocker()` answers for each of those states. */
function blockersFor(states) {
  const sandbox = createSandbox({});
  const raw = runInSandbox(
    UI_SRC,
    sandbox,
    `(function () {
      var states = ${JSON.stringify(states)};
      var out = {};
      Object.keys(states).forEach(function (k) { out[k] = acceptBlocker(states[k]); });
      return out;
    })()`
  );
  return JSON.parse(JSON.stringify(raw));
}

describe('the accept is offered exactly where the server accepts (T-0401)', () => {
  it('answers what server/closing.js answers, state by state and refusal by refusal', () => {
    const blockers = blockersFor(GIT_STATES);
    for (const [name, state] of Object.entries(GIT_STATES)) {
      const server = mergeCheck(state);
      const expected = server.accept ? null : server.reason;
      assert.strictEqual(
        blockers[name],
        expected,
        `${name}: the page says ${JSON.stringify(blockers[name])}, the server ${JSON.stringify(server)}`
      );
    }
  });

  it('goes on offering it where the project simply has no git', async () => {
    for (const git of ['no-git', 'not-a-repo']) {
      const sandbox = dialog({ state: { git, branch: null, branches: [], merged: null } });
      await flush();
      const view = sandbox.probe();
      // A briefboard project without git is legitimate and `done` must stay
      // reachable there; the server records the verdict, so the board offers it.
      assert.ok(/data-closing-accept(?! disabled)/.test(view.html), `${git}: ${view.html}`);
    }
  });

  it('refuses to offer it when the git call never came back, in words of its own', async () => {
    const sandbox = dialog({ state: GIT_STATES['a git call that never came back'] });
    await flush();
    const view = sandbox.probe();
    assert.ok(/data-closing-accept disabled/.test(view.html), view.html);
    // Never the other refusal's words: told the branch is not merged, a person
    // would go looking for one to merge, and nobody managed to ask (PROTOCOL §3.6).
    assert.strictEqual(whyFor(view.html, 'accept'), 'git did not answer', view.html);
  });

  it('refuses when git answered and the merge question did not, and does not call that unmerged', async () => {
    const sandbox = dialog({ state: GIT_STATES['a merge question git left unanswered'] });
    await flush();
    const view = sandbox.probe();
    assert.ok(/data-closing-accept disabled/.test(view.html), view.html);
    // Its own words: not the unmerged branch's, and not the timeout's — nothing
    // timed out here. The line above the buttons and the removal beside them now
    // say the same (T-0425); the section at the end of this file holds them to it.
    assert.strictEqual(
      whyFor(view.html, 'accept'),
      'git answered, and said nothing about the merge',
      view.html
    );
  });

  it('refuses for a class this page has never heard of, and still says something', async () => {
    const sandbox = dialog({ state: GIT_STATES['a failure class nobody here has heard of'] });
    await flush();
    const view = sandbox.probe();
    // The safe default: a server that learns a fourth way to refuse does not
    // silently start offering the button on a page nobody has updated yet.
    assert.ok(/data-closing-accept disabled/.test(view.html), view.html);
    // And a disabled control that stays silent is what T-0121 and T-0144 ruled
    // out, so the fallback wording is there too.
    const why = whyFor(view.html, 'accept');
    assert.ok(why && why.trim(), view.html);
  });
});

describe('the confirm names the check the acceptance will not carry (T-0401)', () => {
  const lastConfirm = (sandbox) => sandbox.confirmCalls[sandbox.confirmCalls.length - 1];

  it('says nothing extra when git verified the merge', async () => {
    const sandbox = dialog({ state: MERGED });
    await flush();
    sandbox.confirmReturn = false;
    await sandbox.click('accept');
    assert.ok(lastConfirm(sandbox).includes('final'), lastConfirm(sandbox));
    assert.ok(!lastConfirm(sandbox).includes('no merge check'), lastConfirm(sandbox));
  });

  it('says so for every acceptance that verified nothing', async () => {
    const names = [
      'no git on the machine',
      'a project that is not a working tree',
      'no branch at all',
      'two branches for one task',
    ];
    for (const name of names) {
      const sandbox = dialog({ state: GIT_STATES[name] });
      await flush();
      sandbox.confirmReturn = false;
      await sandbox.click('accept');
      const asked = lastConfirm(sandbox);
      assert.ok(asked.includes('carries no merge check'), `${name}: ${asked}`);
      // And it is still the warning it always carried: `done` has no way back.
      assert.ok(asked.includes('final'), `${name}: ${asked}`);
      assert.ok(
        !sandbox.fetch.calls.some((c) => /\/done$/.test(c.url)),
        `${name}: a refused confirmation posts nothing`
      );
    }
  });
});

// ---------- the line above the buttons says what the buttons say (T-0425) ----------
//
// `closingStateLine()` answered the merge question for itself, so `merged: null`
// with git `ok` — the state T-0389 named `check-failed` — was painted "the branch
// is not merged" directly above an Accept button that, since T-0401, refuses it
// under a different name. Two answers on one card, and the line is the one a
// person reads first.

/** What the real page's `closingStateLine()` answers for each of those states. */
function stateLinesFor(states) {
  const sandbox = createSandbox({});
  const raw = runInSandbox(
    UI_SRC,
    sandbox,
    `(function () {
      var states = ${JSON.stringify(states)};
      var out = {};
      Object.keys(states).forEach(function (k) { out[k] = closingStateLine(states[k]); });
      return out;
    })()`
  );
  return JSON.parse(JSON.stringify(raw));
}

/** The rendered state line, which is one div and not the whole block. */
function stateLineText(html) {
  const m = /<div class="closing-state [^"]*">([^<]*)</.exec(html);
  return m ? m[1] : null;
}

describe('the state line reads the same verdict as the button (T-0425)', () => {
  it('calls a branch merged, or unmerged, exactly where server/closing.js does', () => {
    const lines = stateLinesFor(GIT_STATES);
    for (const [name, state] of Object.entries(GIT_STATES)) {
      const server = mergeCheck(state);
      // Held against the rule itself and not against the table that words it: a
      // `mergeCheck()` that stops answering `not-merged` for some state has to
      // take the line with it, which is the point of the line no longer deciding.
      assert.strictEqual(
        lines[name].key === 'closing_state_merged',
        server.accept === true && server.check === 'merged',
        `${name}: the line says ${lines[name].key}, the server ${JSON.stringify(server)}`
      );
      assert.strictEqual(
        lines[name].key === 'closing_state_unmerged',
        server.accept === false && server.reason === 'not-merged',
        `${name}: the line says ${lines[name].key}, the server ${JSON.stringify(server)}`
      );
      // And the state this card is about, held the same way round: the wording
      // T-0389 gave a merge question that got no answer belongs to exactly the
      // states the server refuses under that name, and to no other.
      assert.strictEqual(
        lines[name].key === 'closing_state_check_failed',
        server.accept === false && server.reason === 'check-failed',
        `${name}: the line says ${lines[name].key}, the server ${JSON.stringify(server)}`
      );
    }
  });

  it('a merge question git left unanswered: the line and the accept say the same thing', async () => {
    const sandbox = dialog({ state: GIT_STATES['a merge question git left unanswered'] });
    await flush();
    const view = sandbox.probe();
    const line = stateLineText(view.html);
    assert.ok(line && line.trim(), view.html);
    // The half that fails on the old wording: told the branch is not merged, a
    // person goes looking for one to merge, and nobody managed to ask (PROTOCOL §3.6).
    assert.ok(!/not merged/.test(line), `the state line still calls it unmerged: ${line}`);
    assert.match(line, /said nothing about whether the branch is merged into main/);
    assert.strictEqual(
      whyFor(view.html, 'accept'),
      'git answered, and said nothing about the merge',
      view.html
    );
    // Nor is a command offered to merge it: that hint is `merged === false`'s.
    assert.ok(!view.html.includes('data-closing-command'), view.html);
  });

  it('still blocks the removal there, without claiming a merge was checked', async () => {
    const sandbox = dialog({ state: GIT_STATES['a merge question git left unanswered'] });
    await flush();
    const view = sandbox.probe();
    // Deleting a worktree has no undo, so every doubt blocks it (T-0099). That
    // is behaviour and it stays; what changed is what it tells the person.
    assert.ok(/data-closing-remove disabled/.test(view.html), view.html);
    assert.strictEqual(
      whyFor(view.html, 'remove'),
      'git answered, and said nothing about the merge',
      view.html
    );
  });

  it('goes on calling a branch HEAD does not have unmerged, with its command', async () => {
    const sandbox = dialog({ state: UNMERGED });
    await flush();
    const view = sandbox.probe();
    // The state the new wording must not swallow: here there really is a branch
    // to merge, and the line, the reason and the command all say so.
    assert.strictEqual(stateLineText(view.html), '⟳ the branch is not merged into main');
    assert.strictEqual(whyFor(view.html, 'accept'), 'the branch is not merged', view.html);
    assert.strictEqual(whyFor(view.html, 'remove'), 'the branch is not merged', view.html);
    assert.strictEqual(view.command, 'git merge --no-ff task/T-0001');
  });

  it("says it in the reader's language, not in English", async () => {
    for (const [language, expected] of [
      ['ru', /влита ли ветка в main/],
      ['ja', /マージされているか/],
    ]) {
      const sandbox = dialog({ state: GIT_STATES['a merge question git left unanswered'], lang: language });
      await flush();
      const line = stateLineText(sandbox.probe().html);
      assert.match(line, expected, language);
      assert.ok(!/said nothing about whether/.test(line), `${language} borrows English: ${line}`);
    }
  });
});

describe('open task follows the worker and reviewer', () => {
  it('switches to Review in place without submitting or replacing inputs', async () => {
    const sandbox = dialog({ status: 'in_progress', state: UNMERGED, sessionsConfigured: { orchestrator: true } });
    await flush();
    const draft = sandbox.field('[data-label-area]');
    draft.innerHTML = 'unsaved label';
    sandbox.updateCard('review', true);
    await flush();
    assert.equal(sandbox.field('[data-task-status]').textContent, 'review');
    assert.match(sandbox.field('.desc').innerHTML, /Report updated/);
    assert.doesNotMatch(sandbox.field('[data-session-area]').innerHTML, /data-resume-session/);
    assert.match(sandbox.probe().html, /data-closing-rework disabled/);
    sandbox.updateCard('review', false);
    assert.match(sandbox.field('[data-session-area]').innerHTML, /data-review-session/);
    assert.match(sandbox.probe().html, /data-closing-rework>/);
    assert.match(sandbox.probe().html, /data-closing-accept disabled/);
    assert.equal(sandbox.field('[data-label-area]').innerHTML, 'unsaved label');
    assert.ok(!sandbox.fetch.calls.some((c) => c.init?.method === 'POST'));
  });

  it('removes closing actions during rework and rechecks Git when resubmitted', async () => {
    const sandbox = dialog({ status: 'review', state: UNMERGED });
    await flush();
    sandbox.updateCard('in_progress', true);
    assert.equal(sandbox.field('[data-task-closing]').innerHTML, '');
    sandbox.updateCard('review', false);
    await flush();
    assert.equal(sandbox.fetch.calls.filter((c) => c.url === '/api/git/T-0001').length, 2);
    assert.match(sandbox.probe().html, /data-closing-accept disabled/);
  });
});
