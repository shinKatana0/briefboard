'use strict';

require('./helpers/env.js');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startBoard } = require('./helpers/board.js');
const { fetch } = require('./helpers/bounded.js');
const { readJson, answerOf } = require('./helpers/response.js');
const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { parseBacklog } = require('../server/parser.js');
const { extractCriteria } = require('../server/acceptance-review.js');

const draft = { action: 'preview', outcome: 'Print 東京', criteria: 'Show the text\nExit with 0', scope: '' };

it('a first manual brief has an independent preview, save and approval under the task lock', async () => {
  const root = tempDir('board-brief-');
  const doc = path.join(root, 'doc');
  const folder = path.join(doc, 'brief');
  const backlog = path.join(doc, 'backlog.md');
  fs.mkdirSync(doc);
  const server = await startBoard(root);
  const tasks = () => parseBacklog(fs.readFileSync(backlog, 'utf8'));
  const post = async (endpoint, data, status, headers) => {
    const res = await fetch(server.baseUrl + '/api/task' + endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data),
    });
    const body = await readJson(res);
    assert.equal(res.status, status, answerOf(body));
    return body;
  };
  const brief = (body, expected = 200, headers) => post('/T-0001/brief-draft', body, expected, headers);
  try {
    await post('', { title: 'Print the city' }, 201);
    const before = fs.readFileSync(backlog, 'utf8');
    await brief(draft, 403, { Origin: 'https://example.invalid' });
    await brief(draft, 403, { 'X-Forwarded-Host': 'localhost' });
    await brief({ ...draft, criteria: ' ' }, 400);
    await brief({ ...draft, filename: 'other.md' }, 400);
    await brief({ action: 'approve' }, 409);
    const preview = await brief(draft);
    assert.deepEqual(extractCriteria(preview.text), ['Show the text', 'Exit with 0']);
    assert.equal(fs.readFileSync(backlog, 'utf8'), before);
    assert.equal(fs.existsSync(folder), false);
    const save = { ...draft, action: 'save', revision: preview.revision };
    await brief({ ...save, scope: 'different' }, 409);
    await brief(save);
    await brief(save, 409);
    assert.equal(tasks()[0].status, 'open');
    assert.deepEqual(tasks()[0].briefs, ['T-0001-01']);
    assert.deepEqual(fs.readdirSync(folder), ['T-0001-01-task.md']);
    const file = path.join(folder, 'T-0001-01-task.md');
    assert.equal(fs.readFileSync(file, 'utf8'), preview.text);
    const read = await brief({ action: 'read' });
    const approve = { action: 'approve', revision: read.revision };
    fs.appendFileSync(file, '- [ ] Check the output\n');
    assert.equal((await brief(approve, 409)).reason, 'changed');
    assert.equal(tasks()[0].status, 'open');
    const changed = await brief({ action: 'read' });
    await brief({ ...approve, revision: changed.revision });
    assert.equal(tasks()[0].status, 'ready');
    await brief(approve, 409);
    assert.equal(tasks()[0].status, 'ready');
  } finally {
    await server.stop();
    removeOrReport(root);
  }
});

it('a blocked task keeps its brief, never overwriting an unlinked file or following a linked folder', async () => {
  const root = tempDir('board-brief-path-');
  const doc = path.join(root, 'doc');
  const folder = path.join(doc, 'brief');
  const backlog = path.join(doc, 'backlog.md');
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  fs.mkdirSync(doc);
  fs.writeFileSync(backlog, '# Backlog\n\n## T-0001 · Medium · Build\n- type: feature\n- status: open\n- created: 2026-01-01\n- closed: —\n- briefs:\n- depends: T-0002\n');
  const server = await startBoard(root);
  const send = async body => {
    const res = await fetch(server.baseUrl + '/api/task/T-0001/brief-draft', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return readJson(res);
  };
  try {
    const preview = await send(draft);
    const save = { ...draft, action: 'save', revision: preview.revision };
    fs.symlinkSync(other, folder, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal((await send(save)).reason, 'unsafe-folder');
    assert.deepEqual(fs.readdirSync(other), []);
    fs.unlinkSync(folder);
    fs.mkdirSync(folder);
    const prior = path.join(folder, 'T-0001-01-old.md');
    fs.writeFileSync(prior, 'keep');
    assert.equal((await send(save)).reason, 'brief-exists');
    assert.equal(fs.readFileSync(prior, 'utf8'), 'keep');
    fs.renameSync(prior, path.join(other, 'prior.md'));
    assert.equal((await send(save)).status, 'open');
    const review = await send({ action: 'read' });
    assert.equal((await send({ action: 'approve', revision: review.revision })).reason, 'blocked');
    assert.equal(parseBacklog(fs.readFileSync(backlog, 'utf8'))[0].status, 'open');
  } finally {
    await server.stop();
    removeOrReport(root);
  }
});
