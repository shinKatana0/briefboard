'use strict';

require('./helpers/env.js');
const assert = require('node:assert/strict');
const { it } = require('node:test');
const { loadUiScript, createSandbox, runInSandbox } = require('./helpers/ui-harness');

it('shows exact preview files and sends a plan identity without sending paths', async () => {
  const time = '2026-12-27T13:00:00.000Z';
  const id = 'a'.repeat(32);
  const name = 'T-0001-ordinary-' + 'b'.repeat(32);
  const file = 'segment-1.log';
  const policy = { automatic: false, days: 7 };
  const base = { configured: 0, active: null, latest: null, lastComplete: null, volume: null };
  const empty = { available: true, enabled: true, automaticAvailable: true, busy: false, hints: [], policy,
    history: [], warning: null, pending: null, plan: null };
  const preview = { ...empty, plan: { id, expiresAt: time, logicalBytes: '12', physicalBytes: null,
    candidates: [{ name, completedAt: time, files: [{ name: file, bytes: '12' }] }], skipped: { retention: 1 } },
    hints: [{ label: '<b>read only</b>', coverage: 'measured', logicalBytes: '6' }] };
  const removed = { ...empty, history: [{ at: time, name, result: 'removed', logicalBytes: '12' }] };
  const calls = [];
  const sandbox = createSandbox({ fetch: async (url, request) => {
    if (request?.method === 'POST') calls.push({ url, body: JSON.parse(request.body) });
    const cleanup = url.endsWith('/preview') ? preview : url.endsWith('/run') ? removed : empty;
    return { ok: true, json: async () => ({ ...base, cleanup }) };
  } });
  sandbox.document.getElementById('storage-content').replaceChildren = function (...children) {
    this.children.length = 0;
    for (const child of children) this.appendChild(child);
  };
  const rendered = JSON.parse(await runInSandbox(loadUiScript(), sandbox, `(async () => {
    try {
      showView('storage');
      await loadStorage();
      await submitStorageCleanup('preview', {});
      const host = document.getElementById('storage-content');
      const text = node => [[node.tagName, node.textContent], ...node.children.flatMap(text)];
      const before = text(host);
      await submitStorageCleanup('run', { planId: ${JSON.stringify(id)} });
      return JSON.stringify({ before, after: text(host), rawMarkup: host.innerHTML });
    } finally {
      showView('board');
    }
  })()`));
  assert.ok(rendered.before.some(([tag, value]) => tag === 'LI' && value.includes(file)));
  assert.ok(rendered.before.some(([tag, value]) => tag === 'BUTTON' && value === 'Clean this preview'));
  assert.ok(rendered.before.some(([tag, value]) => tag === 'LI' && value.includes('<b>read only</b>')));
  assert.ok(!rendered.before.some(([tag]) => tag === 'B'));
  assert.equal(rendered.rawMarkup, '');
  assert.ok(rendered.after.some(([, value]) => value.includes('Removed')));
  assert.ok(!rendered.after.some(([tag, value]) => tag === 'BUTTON' && value === 'Clean this preview'));
  assert.deepEqual(calls, [
    { url: '/api/storage/cleanup/preview', body: {} },
    { url: '/api/storage/cleanup/run', body: { planId: id } },
  ]);
});
