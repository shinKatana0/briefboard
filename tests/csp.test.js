'use strict';

// T-0399: the board's Content-Security-Policy, checked against the page it is
// computed from and against the thing it exists to refuse.
//
// The point of the policy is not the header. A hole in ui/index.html reaches
// POST /api/task/:id/start, which dispatches a coding agent into a worktree; the
// policy is what stops the NEXT such hole from getting that far. So a test that
// matches the header string proves the header and nothing else, and every
// assertion below is written to fail for the reason it is about:
//
//   - the page's own blocks are checked by DECIDING, the way a browser decides,
//     whether each one would run under the served policy — which is what catches
//     a hash computed over the wrong bytes (it did: see server/csp.js on CRLF);
//   - connect-src and img-src are checked against targets ENUMERATED from the
//     served body, so a fetch added to a third-party host fails this file;
//   - the refusal is checked on an injected script, and the check is proved able
//     to say "this one runs" by being shown a policy under which it does.
//
// Nothing here parses or extracts with server/csp.js. A test that reads the page
// with the code under test can only ever agree with it.
// Run with: npm test

require('./helpers/env.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { fetch } = require('./helpers/bounded.js');
const { startBoard } = require('./helpers/board.js');
const { tempDir } = require('./helpers/tmp.js');

const ROOT = path.join(__dirname, '..');

// ---------- reading a policy the way a browser does ----------

/** `"default-src 'none'; img-src data:"` → `{ 'default-src': ["'none'"], ... }` */
function readPolicy(header) {
  const out = Object.create(null);
  for (const part of String(header).split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length) out[tokens[0].toLowerCase()] = tokens.slice(1);
  }
  return out;
}

/**
 * The text of every `<tag>…</tag>` in `html`, found by scanning for the tags
 * rather than by a regular expression — the same answer as server/csp.js reaches,
 * reached a different way, so the two agreeing means something.
 */
function scanInline(html, tag) {
  const out = [];
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  for (let at = html.indexOf(open); at !== -1; at = html.indexOf(open, at + 1)) {
    const from = at + open.length;
    const to = html.indexOf(close, from);
    if (to === -1) break;
    out.push(html.slice(from, to));
    at = to;
  }
  return out;
}

/**
 * Would a browser execute this inline block under this source list?
 *
 * The whole of the rule and nothing else: a hash or nonce in the list makes
 * 'unsafe-inline' inert, so either the list permits inline outright or a hash of
 * the block's text is in it. The text is newline-normalised because the HTML
 * parser normalises before the hash is taken — the fact that made the first
 * policy this card produced refuse the board's own scripts.
 */
function runsInline(sources, text) {
  if (!sources) return false;
  const hashes = sources.filter((t) => /^'sha(256|384|512)-/i.test(t));
  const nonces = sources.filter((t) => /^'nonce-/i.test(t));
  if (!hashes.length && !nonces.length) {
    return sources.some((t) => t.toLowerCase() === "'unsafe-inline'");
  }
  const parsed = text.replace(/\r\n?/g, '\n');
  return ['sha256', 'sha384', 'sha512'].some((algo) => {
    const digest = crypto.createHash(algo).update(parsed, 'utf8').digest('base64');
    return hashes.includes(`'${algo}-${digest}'`);
  });
}

// ---------- a board serving the real ui/index.html ----------

function makeFixtureRoot() {
  const root = tempDir('briefboard-csp-test-');
  fs.mkdirSync(path.join(root, 'doc', 'brief'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'doc', 'backlog.md'),
    [
      '# Backlog\n',
      '## T-0001 · Major · A task',
      '- type: feature',
      '- status: backlog',
      '- created: 2026-01-01 00:00:00',
      '- closed: —',
      '- briefs: ',
      '',
      'Some description.',
      '',
    ].join('\n')
  );
  return root;
}

let server;
let root;
let policy;
let sources;
let body;

before(async () => {
  root = makeFixtureRoot();
  server = await startBoard(root);
  const res = await fetch(server.baseUrl + '/');
  body = await res.text();
  const header = res.headers.get('content-security-policy');
  assert.ok(header, 'GET / must carry a Content-Security-Policy at all');
  policy = header;
  sources = readPolicy(header);
});

// The removal below is left as it is, and deliberately (T-0450). It is not a
// hook that resets the ground between tests: it is this file's own `after()`,
// and tmp.js's `after()` — registered above it, so it runs first (T-0374) — has
// already removed the same root on removeTree's budget by the time this runs.
// Measured here on 2026-08-27: at this line the root no longer exists and the
// call returns on `force: true`. So there is nothing here for removeOrReport to
// forgive and nothing for removeTree to wait out.
after(async () => {
  if (server) await server.stop();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('the board sends a policy on its own page (T-0399)', () => {
  it('the 304 carries it too', async () => {
    const first = await fetch(server.baseUrl + '/');
    await first.text();
    const etag = first.headers.get('etag');
    const again = await fetch(server.baseUrl + '/', { headers: { 'If-None-Match': etag } });
    await again.text();
    assert.strictEqual(again.status, 304, 'the ETag path has to be the one under test');
    // A browser updates a stored response's headers from the 304's. Without this
    // the policy would hold on a first load and on no reload after it.
    assert.strictEqual(again.headers.get('content-security-policy'), policy);
  });

  it("everything not named is refused: default-src 'none'", () => {
    assert.deepStrictEqual(sources['default-src'], ["'none'"]);
  });

  it('script-src permits neither inline script nor eval', () => {
    const script = sources['script-src'];
    assert.ok(script, 'script-src is the directive this card exists for');
    assert.ok(
      !script.some((t) => t.toLowerCase() === "'unsafe-inline'"),
      "'unsafe-inline' would have let T-0387's payload through untouched"
    );
    assert.ok(!script.some((t) => t.toLowerCase() === "'unsafe-eval'"));
    assert.ok(
      script.every((t) => /^'sha256-/.test(t)),
      `script-src must be hashes and nothing else, was: ${script.join(' ')}`
    );
  });

  it('inline event handlers are governed by that same list', () => {
    // The page has none today — that measurement is what made a hash policy
    // possible at all. With script-src-attr left unspelled it falls back to
    // script-src, so an `onclick=` added later is refused rather than quietly
    // permitted. Spelling it out with 'unsafe-inline' is the convenient fix
    // someone reaches for when that happens, and it undoes this card.
    assert.strictEqual(sources['script-src-attr'], undefined);
    assert.strictEqual(sources['script-src-elem'], undefined);
    assert.strictEqual(
      /\son[a-z]+\s*=\s*["']/.test(body),
      false,
      'the page grew an inline handler; under this policy it does not run'
    );
  });
});

describe('the policy fits the page it was computed from (T-0399)', () => {
  it("every inline <script> in the served body would run", () => {
    const scripts = scanInline(body, 'script');
    assert.strictEqual(scripts.length, 2, 'the page has two inline scripts; a third needs a hash too');
    for (const [i, text] of scripts.entries()) {
      assert.ok(
        runsInline(sources['script-src'], text),
        `inline script #${i + 1} is refused by the policy the board serves — the board is broken, not protected`
      );
    }
  });

  it('the inline <style> would too', () => {
    const styles = scanInline(body, 'style');
    assert.strictEqual(styles.length, 1);
    assert.ok(runsInline(sources['style-src'], styles[0]), 'the board would render unstyled');
  });

  it('the style attributes the page builds are permitted, and only as attributes', () => {
    // Seven `style="..."` attributes are built inside innerHTML templates and a
    // hash cannot cover an attribute (T-0446 removes them). The keyword must be
    // in style-src-attr and NOT beside the hash in style-src, where a hash in
    // the same list makes it inert and the attributes break.
    assert.ok(body.includes('style="'), 'the page still builds style attributes at all');
    assert.deepStrictEqual(sources['style-src-attr'], ["'unsafe-inline'"]);
    assert.ok(!(sources['style-src'] || []).some((t) => t.toLowerCase() === "'unsafe-inline'"));
  });

  it('connect-src covers every target the page reaches for, enumerated from the page', () => {
    const targets = [
      ...body.matchAll(/\bfetch\(\s*(['"`])([^'"`]*)\1/g),
      ...body.matchAll(/\bnew EventSource\(\s*(['"`])([^'"`]*)\1/g),
    ].map((m) => m[2]);
    // Every call site must be one this enumeration can see. Without it the test
    // would pass over a `fetch(url)` whose url is built somewhere else — the one
    // shape that can reach a host connect-src has never been asked about.
    const callSites = (body.match(/\bfetch\(/g) || []).length;
    assert.ok(callSites >= 19, `the page fetches from ${callSites} places; that number only grows`);
    assert.strictEqual(
      [...body.matchAll(/\bfetch\(/g)].filter((m) => !/['"`]/.test(body[m.index + 'fetch('.length])).length,
      0,
      'a fetch whose target is not a literal cannot be checked against connect-src by reading the page'
    );
    assert.ok(targets.length >= 8, `expected the page's fetch/EventSource targets, found ${targets.length}`);
    assert.ok(
      targets.some((t) => t === '/events'),
      'the SSE stream must be among them, or this test is not looking at the live board'
    );
    const foreign = targets.filter((t) => !t.startsWith('/'));
    assert.deepStrictEqual(
      foreign,
      [],
      `these targets are not same-origin, so connect-src 'self' would refuse them: ${foreign.join(', ')}`
    );
    assert.ok(sources['connect-src'].includes("'self'"));
  });

  it("img-src covers the page's only image, its data: favicon", () => {
    const icons = [...body.matchAll(/<link[^>]*rel="icon"[^>]*href="([^"]*)"/g)].map((m) => m[1]);
    assert.strictEqual(icons.length, 1, 'the page has one icon link');
    assert.ok(icons[0].startsWith('data:'), 'and it is a data: URI');
    assert.ok(sources['img-src'].includes('data:'));
  });

  it('the directives default-src cannot cover are spelled out', () => {
    // form-action, base-uri and frame-ancestors do not fall back to default-src,
    // so 'none' there is the only thing standing between an injected <form> or
    // <base> and somewhere else, and between the board and being framed.
    assert.deepStrictEqual(sources['form-action'], ["'none'"]);
    assert.deepStrictEqual(sources['base-uri'], ["'none'"]);
    assert.deepStrictEqual(sources['frame-ancestors'], ["'none'"]);
  });
});

describe('the policy refuses the thing it exists for (T-0399)', () => {
  // The shape T-0387 removed: a script that reaches the page from a file the
  // board reads, in an origin where sameOrigin() passes.
  const PAYLOAD = "fetch('/api/task/T-0001/start',{method:'POST'})";

  it('an injected inline script does not run', () => {
    assert.strictEqual(runsInline(sources['script-src'], PAYLOAD), false);
  });

  it('the same check says "runs" under a policy that permits inline', () => {
    // Without this the test above would pass against a check that answers false
    // to everything — which is every mistake this kind of evaluator makes.
    assert.strictEqual(runsInline(["'unsafe-inline'"], PAYLOAD), true);
  });

  it('a hash beside it is what makes it refuse: the payload hashed IS allowed', () => {
    const digest = crypto.createHash('sha256').update(PAYLOAD, 'utf8').digest('base64');
    assert.strictEqual(runsInline([`'sha256-${digest}'`], PAYLOAD), true);
  });

  it('the page\'s own script refused by one changed byte, so the hash is over content', () => {
    const [first] = scanInline(body, 'script');
    assert.strictEqual(runsInline(sources['script-src'], first), true);
    assert.strictEqual(
      runsInline(sources['script-src'], `${first} `),
      false,
      'a hash that survives a changed body is not a hash of the body'
    );
  });
});

// ---------- the capture keeps the policy rather than stripping it ----------

describe('a screenshot capture runs under the policy, widened by what it injects (T-0399)', () => {
  let shot;
  before(async () => {
    shot = await import(pathToFileURL(path.join(ROOT, 'tools', 'screenshot.mjs')).href);
  });

  const boardPolicy = () => policy;

  it("the page's own blocks still run through the proxy's rewrite", () => {
    const widened = readPolicy(
      shot.capturePolicy(boardPolicy(), { scripts: shot.injectedScriptSources('en'), allowEval: false })
    );
    for (const text of scanInline(body, 'script')) {
      assert.ok(runsInline(widened['script-src'], text), 'the capture would photograph a dead board');
    }
  });

  it('and so does every script the capture puts into the page', () => {
    for (const snippet of [null, "openTask('T-0001')"]) {
      const injected = shot.injectedScriptSources('en', snippet);
      const widened = readPolicy(
        shot.capturePolicy(boardPolicy(), { scripts: injected, allowEval: Boolean(snippet) })
      );
      for (const text of injected) {
        assert.ok(runsInline(widened['script-src'], text), `an injected script is refused (snippet: ${snippet})`);
      }
    }
  });

  it('the scripts it hashes are the scripts it injects', () => {
    // The two live in different functions, so this is the join that keeps them
    // from drifting: a hash of something the page never gets is not protection,
    // it is a capture that fails a day later for no visible reason. The count is
    // asserted first because the cheap way to make the two lists agree is for
    // both to lose the runner, and that agrees about nothing.
    const html = shot.injectCapturePreamble(
      '<!doctype html><html><head>\n</head><body><div>b</div></body></html>',
      'ja',
      "openTask('T-0001')"
    );
    const inPage = scanInline(html, 'script');
    assert.strictEqual(inPage.length, 2, 'a snippet run injects the preamble AND the runner');
    assert.ok(inPage[1].includes("openTask('T-0001')"), 'and the second one carries the snippet');
    assert.deepStrictEqual(inPage, shot.injectedScriptSources('ja', "openTask('T-0001')"));
  });

  // The tests above ask capturePolicy() a question. This one asks the proxy, and
  // they are not the same question: a proxy that computes the right policy and
  // then drops the header — the obvious "just strip it like etag" shortcut —
  // passes every one of them and photographs a board under no policy at all.
  for (const snippet of [null, { flag: '--eval', source: "openTask('T-0001')" }]) {
    it(`the page the proxy serves runs under the header the proxy serves${snippet ? ', with a snippet' : ''}`, async () => {
      const proxy = await shot.startCaptureProxy(server.baseUrl + '/', 'en', snippet);
      try {
        const res = await fetch(proxy.url);
        const html = await res.text();
        const served = res.headers.get('content-security-policy');
        assert.ok(served, 'the capture must keep the policy: a picture taken under none shows nothing about it');
        const script = readPolicy(served)['script-src'];
        const inPage = scanInline(html, 'script');
        assert.strictEqual(inPage.length, snippet ? 4 : 3, "the board's two blocks plus what the capture adds");
        for (const [i, text] of inPage.entries()) {
          assert.ok(runsInline(script, text), `script #${i + 1} of the served page is refused by the served header`);
        }
        assert.strictEqual(
          runsInline(script, "fetch('/api/task/T-0001/start',{method:'POST'})"),
          false,
          'and an injected one still is not'
        );
      } finally {
        await proxy.close();
      }
    });
  }

  it('a plain capture loosens nothing: two hashes and img-src, and that is all', () => {
    const before = readPolicy(boardPolicy());
    const after = readPolicy(shot.capturePolicy(boardPolicy(), { scripts: shot.injectedScriptSources('en') }));
    assert.deepStrictEqual(Object.keys(after), Object.keys(before), 'no directive appears or disappears');
    for (const name of Object.keys(before)) {
      const added = after[name].filter((t) => !before[name].includes(t));
      // One hash for the preamble script, one source for the settle image.
      const allowed = { 'script-src': 1, 'img-src': 1 };
      assert.strictEqual(
        added.length,
        allowed[name] || 0,
        `${name} gained ${added.join(' ') || 'nothing'}; a capture may only add what it injects`
      );
      if (name === 'script-src') assert.match(added[0], /^'sha256-/);
      if (name === 'img-src') assert.deepStrictEqual(added, ["'self'"]);
    }
    assert.ok(
      !after['script-src'].some((t) => t.toLowerCase() === "'unsafe-eval'"),
      "a capture with no --eval must not be the one that proves 'unsafe-eval' harmless"
    );
  });

  it("only a snippet run adds 'unsafe-eval', because only its runner needs one", () => {
    const withSnippet = readPolicy(
      shot.capturePolicy(boardPolicy(), {
        scripts: shot.injectedScriptSources('en', 'x()'),
        allowEval: true,
      })
    );
    assert.ok(withSnippet['script-src'].includes("'unsafe-eval'"));
  });

  it('an injected script is still refused inside a capture', () => {
    const widened = readPolicy(
      shot.capturePolicy(boardPolicy(), { scripts: shot.injectedScriptSources('en'), allowEval: false })
    );
    assert.strictEqual(runsInline(widened['script-src'], "fetch('/api/task/T-0001/start',{method:'POST'})"), false);
  });

  it('a board with no policy is given none', () => {
    assert.strictEqual(shot.capturePolicy('', { scripts: ['x=1'] }), '');
  });

  it("a policy that permits inline outright is left permitting it", () => {
    // Adding a hash to a list that has 'unsafe-inline' and no hash REPLACES the
    // keyword rather than adding to it, so the widening would black out a page
    // that was working. Measured against a briefboard patched to serve
    // `script-src 'unsafe-inline'`: lines 15 and 719 came back refused.
    const widened = readPolicy(
      shot.capturePolicy("default-src 'none'; script-src 'unsafe-inline'", { scripts: ['x=1'] })
    );
    assert.deepStrictEqual(widened['script-src'], ["'unsafe-inline'"]);
    assert.strictEqual(runsInline(widened['script-src'], 'x=1'), true);
    assert.strictEqual(runsInline(widened['script-src'], 'anything at all'), true);
  });

  it('a directive that only default-src covered is spelled out before it is widened', () => {
    // Widening img-src on a policy that has none must not turn "whatever
    // default-src says" into "our source only" — that is a tightening wearing a
    // widening's name.
    const widened = readPolicy(shot.capturePolicy("default-src 'self' data:", { scripts: [] }));
    assert.deepStrictEqual(widened['img-src'], ["'self'", 'data:']);
  });
});
