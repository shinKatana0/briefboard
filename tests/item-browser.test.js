'use strict';

// Track B, B-05 (T-0489), the genuine browser half of the two-proof rule this
// card's Correction 2026-08-02 [sic 2026-09-02] set out: tests/ui-xss.test.js
// and tests/item-presentation.test.js are the house standard — the escaping
// scan plus a render through the real client, on a fake DOM, everywhere with
// no skip. What neither of those starts is an actual browser.
//
// This file does. It reuses tools/screenshot.mjs wholesale — findBrowser() to
// locate a real Chrome or Edge, and run() to drive one against a real board —
// rather than reimplementing any part of launching, proxying or CSP-widening a
// capture. A board holding one item whose every field is a script-injection
// payload — and, since T-0510, one recorded decision whose actor and reason are
// the same payload — is started, the inbox is rendered by the page's OWN
// attentionViewHtml()/attentionDetailHtml() (the exact functions tests/
// item-presentation.test.js already exercises on a fake DOM), and the check is
// synchronous DOM inspection: does an actual `<img>` element exist afterwards.
// If escaping ever regresses, that element exists and the check throws inside
// the page, which tools/screenshot.mjs's runner reports back as a failed
// snippet — this file turns that into a failing test rather than a discarded
// screenshot.
//
// SKIPPED, WITH A REASON, WHERE NO BROWSER IS FOUND — never silently, and never
// downgraded to the fake-DOM proof pretending to be this one. Say in the report
// which of the two actually ran on the machine measured.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { tempDir } = require('./helpers/tmp.js');
const { removeOrReport } = require('./helpers/rm.js');
const { SCHEMA_VERSION, acceptItem } = require('../server/items.js');
const { appendDecision, itemSubjectId } = require('../server/decisions.js');

const SCREENSHOT_CLI = path.join(__dirname, '..', 'tools', 'screenshot.mjs');

// A payload that would leave an OBSERVABLE TRACE if it ran (the refinement's
// own phrase): a real <img> element, findable by this exact marker attribute,
// bearing an onerror handler distinct from any the board's own UI ever writes.
// If escaping holds, none of this ever becomes markup - the browser shows the
// literal characters, and document.querySelector('img[data-xss-marker]') in
// the rendered fragment finds nothing.
const ATTACK = '<img src=x data-xss-marker="1" onerror="window.__xssFired=true">';

const activeRoots = [];

function makeRoot() {
  const root = tempDir('briefboard-item-browser-');
  activeRoots.push(root);
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'doc', 'backlog.md'),
    '# Backlog\n\n## T-0001 · Major · a task that must not move\n\n- type: feature\n- status: ready\n\n'
  );
  return root;
}

afterEach(() => {
  while (activeRoots.length) removeOrReport(activeRoots.pop());
});

// Every field the contract lets a producer fill, carrying the attack — the
// same "every field, not just one" discipline tests/ui-xss.test.js's
// hostileBacklog() and tests/item-presentation.test.js's hostileWireItem()
// both follow. The card (attentionCardHtml) alone already renders producer,
// item_id, statement, the received stamp and the decision badge, so a marker
// anywhere in those is visible with no click required — and the detail is
// rendered into a second element by the same snippet rather than by a second
// interaction (T-0281: one interaction per capture).
function hostileItem() {
  return {
    schema_version: SCHEMA_VERSION,
    producer: ATTACK,
    item_id: 'browser-proof-1',
    statement: ATTACK,
    context: { note: ATTACK },
    evidence: [{ type: ATTACK, ref: ATTACK, at: ATTACK }],
  };
}

// Fully synchronous, deliberately: --eval runs through indirect eval and only
// a SYNCHRONOUS throw is seen by tools/screenshot.mjs's runner (captureRunnerSource
// catches `(0,eval)(src)` itself, not a rejected promise a snippet happens to
// return). loadAttention() is async (it fetches), so this snippet reads
// /api/item and /api/decision with synchronous XMLHttpRequests instead and
// calls the page's own attentionViewHtml() directly - the exact function those
// two answers are handed to in the real path (loadAttention() → renderAttention()
// in ui/index.html, T-0510).
//
// The decision is part of the payload under test now: its `actor` and its
// `reason` are typed by a person, stored, read back and drawn again, so they
// are the newest untrusted input on the page and belong in the browser proof
// beside the item's own fields.
const CHECK_SNIPPET = `(function(){
  function getJson(url) {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', url, false);
    xhr.send(null);
    if (xhr.status !== 200) throw new Error('browser-proof: GET ' + url + ' answered ' + xhr.status);
    return JSON.parse(xhr.responseText);
  }
  var data = getJson('/api/item');
  if (!data.items || data.items.length !== 1) {
    throw new Error('browser-proof: expected exactly one item, saw ' + (data.items || []).length);
  }
  var decisions = getJson('/api/decision').decisions || [];
  if (decisions.length !== 1) {
    throw new Error('browser-proof: expected exactly one decision, saw ' + decisions.length);
  }
  var host = document.createElement('div');
  host.id = 'browser-proof-host';
  host.innerHTML = attentionViewHtml(data.items, decisions, { showHidden: true, unreadable: data.unreadable || 0 });
  document.body.appendChild(host);
  var detail = document.createElement('div');
  detail.id = 'browser-proof-detail';
  detail.innerHTML = attentionDetailHtml(data.items[0], decisions);
  document.body.appendChild(detail);
  if (host.querySelector('img') || detail.querySelector('img')) {
    throw new Error('browser-proof: FAILED - an <img> element exists in the rendered inbox; the hostile payload became markup');
  }
  if (host.textContent.indexOf('img src=x') === -1 || detail.textContent.indexOf('img src=x') === -1) {
    throw new Error('browser-proof: the escaped payload text never reached the page; nothing was proved');
  }
})()`;

describe('a hostile item is inert in a real browser (T-0489, Track B §8 B-05 Correction 2026-09-02)', () => {
  it('an <img>-injection payload renders as text, never as an element, in Chrome or Edge', async (t) => {
    const shot = await import(pathToFileURL(SCREENSHOT_CLI).href);
    const browser = shot.findBrowser();
    if (!browser) {
      t.skip(
        'no Chrome or Edge found on this machine (tools/screenshot.mjs findBrowser()); ' +
          'the fake-DOM proof in tests/item-presentation.test.js and tests/ui-xss.test.js still ran, ' +
          'but the genuine browser proof this test is for did not'
      );
      return;
    }

    const root = makeRoot();
    const backlog = path.join(root, 'doc', 'backlog.md');
    const item = hostileItem();
    acceptItem(backlog, item);
    // Through the real store, with the real subject id the real reader derives:
    // a decision drawn on this page is read back exactly like this one.
    appendDecision(backlog, {
      actor: ATTACK,
      subject: { kind: 'item', id: itemSubjectId(item) },
      type: 'approve',
      reason: ATTACK,
    });

    const outDir = tempDir('briefboard-item-browser-out-');
    activeRoots.push(outDir);
    const out = path.join(outDir, 'proof.png');

    const result = await shot.run({
      argv: ['--eval', CHECK_SNIPPET, '--out', out, '--browser', browser],
      env: { ...process.env, AGENTBOARD_ROOT: root },
      log: () => {},
    });

    // run() only reports success at all if the snippet did not throw (see
    // tools/screenshot.mjs: "did not take effect, so no picture was kept"), so
    // reaching here already means the check above passed inside the browser.
    // Asserted again, explicitly, so a change to that behaviour would fail this
    // test loudly rather than have it pass by construction.
    assert.ok(result, 'the capture produced no result');
    assert.ok(fs.existsSync(result.file), 'the capture reported success but left no picture');
  });
});

// T-0130 (a test must be proved against the mistake it guards, not only
// against already-correct code): this file's own check was run once, by hand,
// against ui/index.html with itemSummaryHtml()'s `esc(item.producer)` swapped
// for the raw `item.producer` - CHECK_SNIPPET then threw
// "browser-proof: FAILED - an <img> element exists in the rendered item list;
// the hostile payload became markup" and tools/screenshot.mjs's run() reported
// it as a failed snippet, exactly as this test expects a real regression to be
// reported. The change was reverted immediately afterwards and is not part of
// this commit; the worker report for T-0489 names this measurement rather than
// leaving it only here.
//
// T-0510 repeated the measurement against the renderer that replaced it: with
// attentionCardHtml()'s `esc(item.producer)` swapped for the raw value the same
// snippet threw the same way, and with decisionActorHtml()'s `esc(d.actor)`
// swapped for the raw actor it threw on the detail. Both were reverted at once;
// the worker report for T-0510 names the measurement.
