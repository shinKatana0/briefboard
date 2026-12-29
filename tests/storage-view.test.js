'use strict';

require('./helpers/env.js');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const { loadHtml, loadUiScript, createSandbox, runInSandbox } = require('./helpers/ui-harness.js');

const UI = loadUiScript();

it('renders local policy, previews through the owner route, and shows reported releases as needing review', async () => {
  const scope = 'b'.repeat(64);
  const effective = { warningGiB: 50, criticalGiB: 20, growthGiB: 5, projectGiB: 0, temporaryGiB: 0, heavyProfiles: [],
    segmentMiB: 20, runMiB: 100, successfulDays: 7, scratchGraceHours: 24, cleanupAutomatic: false, releases: [],
    entries: 15000, files: 10000, directories: 1000, timeMs: 12000, largest: 8 };
  const policy = { revision: 'default', boardKey: scope, defaults: {}, globals: effective, profiles: ['heavy'],
    projects: [{ key: scope, label: '<owner project>', overrides: {}, effective, observedBytes: '1073741824', releasePlan: [] }],
    releasePlan: [{ platform: 'win32', arch: 'x64', channel: 'stable', version: '<reported>', recommendation: 'needs-review' }],
    refusal: { id: 'fixture', taskId: 'T-0001', profile: 'heavy', reason: 'storage-critical', availableBytes: '100',
      overrideAvailable: true, expiresAt: '2026-12-27T19:12:00.000Z' } };
  const calls = [];
  const sandbox = createSandbox({ fetch: async (url, options) => {
    calls.push([url, options?.method, options?.body]);
    return { status: 200, ok: true, json: async () => url.startsWith('/api/storage/settings') ? policy : { tasks: [] } };
  } });
  for (const id of ['storage-content', 'storage-settings-body']) {
    sandbox.document.getElementById(id).replaceChildren = function (...children) {
      this.children.length = 0;
      for (const child of children) this.appendChild(child);
    };
  }
  const actual = JSON.parse(await runInSandbox(UI, sandbox, `(async () => {
    const view = document.getElementById('storage-settings');
    const body = document.getElementById('storage-settings-body');
    const nodes = node => [{ tag: node.tagName, text: node.textContent }, ...node.children.flatMap(nodes)];
    try {
      showView('storage');
      view.open = true;
      await saveStorageSettings('read');
      const loaded = nodes(body);
      storageSettingsDraft.warningGiB = '55';
      await saveStorageSettings('preview');
      const preview = nodes(body).some(node => node.text.startsWith('Preview only.'));
      setLang('ja');
      return JSON.stringify({ loaded, parsed: body.innerHTML, preview,
        heading: document.getElementById('storage-settings-title').textContent });
    } finally { showView('board'); }
  })()`));
  assert.ok(actual.loaded.some(row => row.tag === 'OPTION' && row.text === '<owner project>'));
  assert.ok(actual.loaded.some(row => row.tag === 'LI' && row.text.includes('<reported>') && row.text.includes('Needs review')));
  assert.ok(actual.loaded.some(row => row.tag === 'BUTTON' && row.text === 'Allow one matching attempt'));
  assert.equal(actual.parsed, '');
  assert.equal(actual.preview, true);
  assert.equal(actual.heading, 'ストレージ設定');
  assert.deepEqual(calls.filter(([url]) => url.startsWith('/api/storage/settings')), [
    ['/api/storage/settings', undefined, undefined],
    ['/api/storage/settings/preview', 'POST', '{"scope":"global","revision":"default","values":{"warningGiB":55}}'],
  ]);
});

it('shows the third accessible view, safely renders the cache, and restores the board controls', async () => {
  const projectId = 'project-1';
  const time = new Date().toISOString();
  const file = { project: projectId, name: '<img onerror="bad()">/test.bin', category: 'build', logicalBytes: '1536' };
  const latest = { state: 'partial', finishedAt: time, warnings: ['link-skipped'], inventory: { logicalBytes: '1536', allocatedBytes: null, largest: [file] },
    projects: [{ id: projectId, label: 'One <script>bad()</script>', coverage: 'measured', warnings: {}, logicalBytes: '1536',
      allocatedBytes: null, files: 1, volume: null, categories: { build: '1536' }, largest: [file] }] };
  const snapshot = { volume: { availableBytes: '2147483648', capacityBytes: '4294967296', observedAt: time },
    latest, lastComplete: null, cleanup: { available: false }, configured: 1 };
  const requests = [];
  const sandbox = createSandbox({ fetch: async (url, options) => {
    if (String(url).startsWith('/api/storage')) requests.push([url, options]);
    if (url === '/api/board') return { ok: true, json: async () => ({ tasks: [] }) };
    return { ok: true, json: async () => snapshot };
  } });
  sandbox.document.getElementById('storage-content').replaceChildren = function (...children) {
    this.children.length = 0;
    for (const child of children) this.appendChild(child);
  };
  const actual = JSON.parse(await runInSandbox(UI, sandbox, `(async () => {
    showView('storage');
    await loadStorage();
    const host = document.getElementById('storage');
    const elementList = (node) => [{ tag: node.tagName, text: node.textContent, label: node.getAttribute('aria-label') },
      ...node.children.flatMap(elementList)];
    const storageContent = document.getElementById('storage-content');
    const initial = { board: document.getElementById('board').hidden, hidden: host.hidden,
      pressed: document.getElementById('open-storage').getAttribute('aria-pressed'),
      excluded: document.getElementById('new-task').hidden,
      content: elementList(storageContent), parsedMarkup: storageContent.innerHTML,
      status: document.getElementById('storage-status').textContent };
    await loadStorage('refresh');
    await loadStorage('cancel');
    setLang('ru');
    const ruHeading = document.getElementById('storage-heading').textContent;
    showView('board');
    return JSON.stringify({ initial, ruHeading, boardRestored: !document.getElementById('board').hidden && host.hidden,
      controlsRestored: !document.getElementById('new-task').hidden });
  })()`));
  assert.deepEqual([actual.initial.board, actual.initial.hidden, actual.initial.pressed, actual.initial.excluded], [true, false, 'true', true]);
  const nodes = actual.initial.content;
  assert.equal(actual.initial.parsedMarkup, '');
  assert.ok(nodes.some(node => node.tag === 'STRONG' && node.text === 'One <script>bad()</script>'));
  assert.ok(nodes.some(node => node.tag === 'STRONG' && node.text === file.name));
  assert.ok(!nodes.some(node => ['IMG', 'SCRIPT'].includes(node.tag)));
  assert.ok(nodes.some(node => node.text === '1.5 KiB'));
  assert.ok(nodes.some(node => /No verified cleanup source/.test(node.text)));
  assert.ok(nodes.some(node => node.tag === 'PROGRESS' && node.label === 'Capacity'));
  assert.equal(actual.initial.status, 'Partial measurement');
  assert.equal(actual.ruHeading, 'Хранилище');
  assert.ok(actual.boardRestored && actual.controlsRestored);
  assert.match(loadHtml(), /id="storage" aria-labelledby="storage-heading" hidden/);
  assert.deepEqual(requests.filter(([, options]) => options?.method === 'POST').map(([url]) => url), ['/api/storage/refresh', '/api/storage/cancel']);
});

it('shows observed growth and safe read-only Storage conditions without fetching them on Tasks', async () => {
  assert.match(loadHtml(), /<aside id="storage-attention" class="storage-alert-inbox" hidden><\/aside>/);
  const from = '2026-10-24T10:02:00.000Z';
  const at = '2026-10-25T10:03:00.000Z';
  const label = '<img src=x onerror=bad()>';
  const alerts = [{ id: 'volume-pressure', severity: 'critical', at, availableBytes: '1073741824', suppressed: false, reason: null },
    { id: 'project-growth', severity: 'warning', at, from, projects: [{ label, changeBytes: '5368709120' }], suppressed: true, reason: 'stale' }];
  const day = { window: 'day', state: 'comparable', from, to: at, changeBytes: '5368709120',
    projects: alerts[1].projects, categories: [{ label: 'build', changeBytes: '5368709120' }] };
  const history = { status: 'available', storedAt: at, windows: [day, { window: 'month', state: 'incompatible' }],
    volume: { state: 'insufficient' }, points: [{ at: from, logicalBytes: '5368709120' }, { at, logicalBytes: '10737418240' }], alerts };
  const requests = [];
  const replies = { status: 200 };
  const sandbox = createSandbox({ fetch: async (url, options) => {
    requests.push([url, options?.method]);
    if (url === '/api/storage/alerts') return { status: replies.status, ok: replies.status === 200,
      json: async () => ({ alerts: replies.empty ? [] : alerts }) };
    return { ok: true, json: async () => url === '/api/storage' ? { history } : { tasks: [], items: [], decisions: [] } };
  } });
  sandbox.setStorageReply = (status, empty) => Object.assign(replies, { status, empty });
  for (const id of ['storage-content', 'storage-attention']) {
    sandbox.document.getElementById(id).replaceChildren = function (...children) {
      this.children.length = 0;
      for (const child of children) this.appendChild(child);
      this.firstChild = this.children[0];
    };
  }
  const actual = JSON.parse(await runInSandbox(UI, sandbox, `(async () => {
    const inbox = document.getElementById('storage-attention');
    const view = document.getElementById('storage-content');
    const list = node => [{ tag: node.tagName, text: node.textContent, value: node.value }, ...node.children.flatMap(list)];
    showView('board');
    const initiallyHidden = inbox.hidden;
    try {
      showView('attention');
      await loadStorageAlerts();
      const attention = { hidden: inbox.hidden, content: list(inbox), parsed: inbox.innerHTML };
      setStorageReply(503);
      await loadStorageAlerts();
      const uncertain = list(inbox).some(node => node.text.includes('Current reading unavailable'));
      setStorageReply(200, true);
      await loadStorageAlerts();
      const resolved = inbox.hidden && !inbox.children.length;
      setStorageReply(200);
      await loadStorageAlerts();
      setStorageReply(403);
      await loadStorageAlerts();
      const denied = inbox.hidden && !inbox.children.length;
      showView('storage');
      await loadStorage();
      const storage = list(view);
      setLang('ja');
      const translated = list(view).some(node => node.text === '使用量の増減');
      return JSON.stringify({ initiallyHidden, attention, storage, storageHidesInbox: inbox.hidden, translated, uncertain, resolved, denied });
    } finally {
      showView('board');
    }
  })()`));
  assert.equal(actual.initiallyHidden, true);
  assert.equal(actual.attention.hidden, false);
  assert.equal(actual.attention.parsed, '');
  assert.ok(actual.attention.content.some(node => node.tag === 'BUTTON' && node.text === 'Open Storage'));
  assert.ok(actual.attention.content.some(node => node.text.includes('Stale reading')));
  assert.ok(actual.attention.content.some(node => node.tag === 'LI' && node.text.includes(label)));
  assert.ok(!actual.attention.content.some(node => node.tag === 'IMG'));
  assert.ok(actual.uncertain && actual.resolved && actual.denied);
  assert.deepEqual(actual.storage.filter(node => node.tag === 'PROGRESS').map(node => node.value), [500, 1000]);
  assert.ok(actual.storage.some(node => node.text === '+5 GiB'));
  assert.ok(actual.storage.some(node => node.text === 'No compatible sample in the comparison window.'));
  assert.equal(actual.storageHidesInbox, true);
  assert.equal(actual.translated, true);
  const firstAttention = requests.findIndex(([url]) => url === '/api/item');
  const firstAlerts = requests.findIndex(([url]) => url === '/api/storage/alerts');
  assert.ok(firstAttention >= 0 && firstAlerts > firstAttention);
  assert.ok(requests.filter(([url]) => url === '/api/storage/alerts').every(([, method]) => !method));
});
