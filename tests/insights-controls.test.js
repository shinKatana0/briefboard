'use strict';

require('./helpers/env.js');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const { createSandbox, loadUiScript, runInSandbox, loadHtml } = require('./helpers/ui-harness');

function board(lang = 'en') {
  const box = createSandbox({ storage: { lang } });
  box.AbortSignal = AbortSignal;
  runInSandbox(loadUiScript(), box);
  return box;
}

function all(node) {
  return [node, ...node.children.flatMap(all)];
}

const off = { managed: false, codex: false, claude: false, kimi: false };

it('shows existing permission separately from a new choice and skips without writing', () => {
  for (const lang of ['en', 'ru', 'ja']) {
    const box = board(lang);
    const opened = box.document.createElement('section');
    const before = box.fetchCalls.length;
    box.insightsControls(opened, { sources: off, revision: 'original' });
    const check = all(opened).filter(el => el.type === 'checkbox');
    assert.equal(check.length, 4);
    assert.ok(check.every(el => !el.checked));
    assert.ok(all(opened).every(el => el.textContent !== 'undefined'));
    check[1].checked = true;
    all(opened).find(el => el.id === 'insights-skip').click();
    assert.ok(check.every(el => !el.checked));
    assert.equal(box.fetchCalls.length, before);
    const unavailable = box.document.createElement('section');
    box.insightsControls(unavailable, null);
    assert.ok(!all(unavailable).some(el => el.type === 'checkbox'));
  }
});

it('posts exactly the changed source set with the server revision and handles refusal', async () => {
  const box = board();
  const host = box.document.createElement('section');
  const current = { ...off, kimi: true };
  box.insightsControls(host, { sources: current, revision: 'prior' });
  const inputs = all(host).filter(el => el.type === 'checkbox');
  assert.equal(inputs.find(el => el.value === 'kimi').checked, true);
  for (const el of inputs) el.checked = el.value === 'claude';
  box.fetchResponse = { ok: false, status: 409 };
  const submit = all(host).find(el => el.id === 'insights-save');
  submit.click();
  await new Promise(resolve => setImmediate(resolve));
  const posts = box.fetchCalls.filter(row => row.url === '/api/insights/consent' && row.opts.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].opts.headers['X-BriefBoard-Action'], 'insights-consent');
  assert.deepEqual(JSON.parse(posts[0].opts.body), { sources: { ...off, claude: true }, revision: 'prior' });
  assert.match(all(host).map(el => el.textContent).join(' '), /refresh/i);
  assert.equal(current.kimi, true);
});

it('distinguishes no observation from zero tokens and avoids inferring receipt from imported runs', () => {
  const box = board();
  assert.match(loadHtml(), /id="insights-days"><option value="today"/);
  const el = box.document.createElement('section');
  box.insightsActivity(el, {
    sessions: 1, activeProjects: 1, incompleteSessions: 1,
    byClient: [{ value: 'claude', sessions: 1, paired: 0, tokenSamples: 0, medianDurationMs: null, reportedTotalTokens: null }],
    byProvider: [], byModel: [], byMode: [], byProject: [], recent: [],
    bySource: [{ value: 'managed', sessions: 1, lastEventAt: null }],
  }, new Map(), { totals: {}, costs: [] });
  const text = all(el).map(n => n.textContent).join(' ');
  assert.match(text, /Claude Code/);
  assert.match(text, /No matching event/);
  assert.match(text, /Unknown/);
  assert.doesNotMatch(text, /Invalid Date|undefined|NaN/);
  assert.equal(box.observedNumber(0), '0');
  assert.equal(box.observedNumber(null), 'Unknown');
});

it('replaces panel nodes on refresh and removes controls when permission is unavailable', () => {
  const box = board();
  const host = box.document.createElement('section');
  box.insightsControls(host, { sources: off, revision: 'original' });
  assert.equal(all(host).filter(el => el.type === 'checkbox').length, 4);
  const placeholder = box.document.createElement('p');
  host.replaceChildren(placeholder);
  assert.equal(host.firstChild, placeholder);
  assert.equal(all(host).filter(el => el.type === 'checkbox').length, 0);
  host.replaceChildren();
  assert.equal(host.firstChild, null);
  box.insightsControls(host, null);
  assert.equal(all(host).filter(el => el.type === 'checkbox').length, 0);
});
