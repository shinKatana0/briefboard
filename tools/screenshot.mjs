#!/usr/bin/env node
/**
 * screenshot.mjs — look at the board with your own eyes, from a session that is
 * not allowed to start one (T-0143).
 *
 *   node tools/screenshot.mjs [--lang en|ru|ja] [--width 1400] [--height 900]
 *                             [--out FILE] [--browser PATH]
 *                             [--eval JS | --click SELECTOR] [--allow-crop]
 *
 * Starts a throwaway board on PORT=auto, captures the page with an installed
 * Chrome or Edge, stops the board, and prints the path of the png — a file the
 * agent can then open and describe.
 *
 * --eval/--click reach what only exists after an interaction — a card's dialog,
 * the label popover, the new-task form (T-0281). Everything about running them
 * safely is in the comment above captureRunnerSource.
 *
 * The size it reports is the viewport the page measured for itself, never the
 * one that was asked for: a browser window has a minimum width, and below it
 * the page is laid out wider than the picture (T-0529). See viewportVerdict.
 *
 * It is the one part of briefboard that needs something installed. That
 * something is a browser, not an npm package: the zero-dependency promise is
 * intact, but a machine without Chrome or Edge cannot run this script, and it
 * says so instead of failing obscurely.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const SERVER = path.join(ROOT, 'server', 'server.js');

// The three languages the UI ships, because a visual criterion is usually about
// the longest of them: German-length words in ru and ja are what make a header
// wrap (T-0137, the task this script exists for).
const LANGS = ['en', 'ru', 'ja'];
// A 14" laptop viewport. Every column of the board fits at this width, so a
// layout that breaks here breaks for a person too; narrower is what a wrapping
// criterion asks for, which is why it is an option.
const DEFAULT_WIDTH = 1400;
const DEFAULT_HEIGHT = 900;

const BOARD_START_MS = 30000;
const BOARD_STOP_MS = 5000;
const BROWSER_MS = 90000;

const USAGE = `usage: node tools/screenshot.mjs [options]

  --lang en|ru|ja   interface language of the capture (default en)
  --width N         viewport width in px (default ${DEFAULT_WIDTH})
  --height N        viewport height in px (default ${DEFAULT_HEIGHT})
  --out FILE        where to write the png (default .briefboard/screenshot-<lang>.png)
  --browser PATH    the Chrome or Edge executable, if it is not where we look
  --eval JS         run JS in the page once the board has drawn, and capture
                    what it opened: --eval "openTask('T-0007')"
  --click SELECTOR  the same for one click: --click "#label-filter-btn"
                    Either fails the run, and keeps no picture, if it throws or
                    leaves the page unchanged.
  --allow-crop      keep the picture even when the browser refused to make the
                    window as narrow as --width asked, and the page is therefore
                    wider than the image. Without it that capture fails.
`;

// A failure the user can act on: printed as one line, without a stack. A stack
// here would be noise — nothing about the machine's browser layout is explained
// by our call frames.
class CliError extends Error {}

function parseOptions(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        lang: { type: 'string' },
        width: { type: 'string' },
        height: { type: 'string' },
        out: { type: 'string' },
        browser: { type: 'string' },
        eval: { type: 'string' },
        click: { type: 'string' },
        'allow-crop': { type: 'boolean' },
        help: { type: 'boolean' },
      },
      allowPositionals: false,
    }));
  } catch (err) {
    throw new CliError(`${err.message}\n\n${USAGE}`);
  }
  if (values.help) return { help: true };

  const lang = values.lang || 'en';
  if (!LANGS.includes(lang)) {
    throw new CliError(`unknown --lang ${JSON.stringify(lang)}; the UI ships ${LANGS.join(', ')}`);
  }
  const size = (name, fallback) => {
    if (values[name] === undefined) return fallback;
    const n = /^\d+$/.test(values[name]) ? Number(values[name]) : NaN;
    if (!Number.isInteger(n) || n < 200 || n > 10000) {
      throw new CliError(`--${name} must be an integer between 200 and 10000`);
    }
    return n;
  };
  // One interaction, not a script: the two options are two spellings of the
  // same slot, and passing both would leave the order between them to be
  // guessed. Driving a sequence is deliberately out of scope (T-0281).
  if (values.eval !== undefined && values.click !== undefined) {
    throw new CliError('--eval and --click are two ways to say the same thing; give one of them');
  }
  for (const name of ['eval', 'click']) {
    if (values[name] !== undefined && !values[name].trim()) {
      throw new CliError(`--${name} is empty; leave it out to capture the board as it loads`);
    }
  }
  const snippet =
    values.eval !== undefined
      ? { flag: '--eval', source: values.eval }
      : values.click !== undefined
        ? { flag: '--click', source: clickSnippet(values.click) }
        : null;

  return {
    lang,
    snippet,
    allowCrop: Boolean(values['allow-crop']),
    width: size('width', DEFAULT_WIDTH),
    height: size('height', DEFAULT_HEIGHT),
    browser: values.browser,
    out: values.out
      ? path.resolve(values.out)
      : path.join(ROOT, '.briefboard', `screenshot-${lang}.png`),
  };
}

// Where a Chromium-based browser lives, per platform. `{ file }` is an absolute
// path, `{ name }` is looked up on PATH — a browser installed by snap, nix or a
// distribution package is on PATH and nowhere predictable.
function browserCandidates(env = process.env, platform = process.platform) {
  const out = [];
  if (platform === 'win32') {
    for (const dir of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
      if (!dir) continue;
      out.push({ file: path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe') });
      out.push({ file: path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe') });
    }
    out.push({ name: 'chrome.exe' }, { name: 'msedge.exe' });
  } else if (platform === 'darwin') {
    out.push(
      { file: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { file: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { file: '/Applications/Chromium.app/Contents/MacOS/Chromium' }
    );
  } else {
    out.push(
      { name: 'google-chrome' },
      { name: 'google-chrome-stable' },
      { name: 'chromium' },
      { name: 'chromium-browser' },
      { name: 'microsoft-edge' },
      { file: '/snap/bin/chromium' }
    );
  }
  return out;
}

function onPath(name, env = process.env) {
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

function findBrowser(candidates = browserCandidates(), env = process.env) {
  for (const candidate of candidates) {
    if (candidate.file && fs.existsSync(candidate.file)) return candidate.file;
    if (candidate.name) {
      const found = onPath(candidate.name, env);
      if (found) return found;
    }
  }
  return null;
}

function describeCandidate(candidate) {
  return candidate.file ? candidate.file : `${candidate.name} (on PATH)`;
}

function noBrowserMessage(candidates) {
  return [
    'no Chrome or Edge found, and the screenshot needs one — it is the only part of',
    'briefboard that requires something installed. Looked at:',
    ...candidates.map((c) => `  ${describeCandidate(c)}`),
    'Install Chrome or Edge, or point the script at it: --browser <path to the executable>',
  ].join('\n');
}

function resolveBrowser(explicit, candidates = browserCandidates()) {
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new CliError(`--browser ${explicit} is not there; give the path of the executable itself`);
    }
    return explicit;
  }
  const found = findBrowser(candidates);
  if (!found) throw new CliError(noBrowserMessage(candidates));
  return found;
}

// PORT=auto (T-0139) is what makes this safe to run while boards are already
// up: the kernel hands out a free port instead of competing for 4571-4590.
// AGENTBOARD_HOST is forced rather than inherited — a screenshot is no reason to
// expose a board with no authentication on a public interface. It is the only
// name that decides the bind: a bare HOST has not since T-0395, so forcing that
// one would guarantee nothing.
function startBoard(env = process.env) {
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...env, PORT: 'auto', AGENTBOARD_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const port = new Promise((resolve, reject) => {
    const done = (fn, value) => {
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(
      () => done(reject, new CliError(`the board did not start within ${BOARD_START_MS}ms\n${output}`)),
      BOARD_START_MS
    );
    // The banner prints the port that was actually bound, which with PORT=auto
    // is the only place it exists. The pipe is read here for a second reason
    // too: an unread one fills and blocks the board (T-0124).
    const read = (chunk) => {
      output += chunk;
      const bound = /^bound:\s+.*?:(\d+)\s*$/m.exec(output);
      if (bound) done(resolve, Number(bound[1]));
    };
    proc.stdout.on('data', read);
    proc.stderr.on('data', (chunk) => {
      output += chunk;
    });
    proc.once('exit', (code) =>
      done(reject, new CliError(`the board exited with code ${code} before it was serving\n${output}`))
    );
  });
  return { proc, port };
}

function waitForExit(proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(proc.exitCode);
  return new Promise((resolve, reject) => {
    const onExit = (code) => {
      clearTimeout(timer);
      resolve(code);
    };
    const timer = setTimeout(() => {
      proc.removeListener('exit', onExit);
      reject(new Error(`process ${proc.pid} did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    proc.once('exit', onExit);
  });
}

async function stopBoard(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill();
  try {
    await waitForExit(proc, BOARD_STOP_MS);
  } catch {
    proc.kill('SIGKILL');
  }
}

// A headless capture is taken when the page finishes loading, and by then the
// board must be both in the right language and drawn. Two things are added to
// the HTML, and they are the whole difference between this picture and what the
// board serves:
//
//   - the language, because the UI keeps it in localStorage and Chrome's
//     --screenshot takes a URL and nothing else;
//   - an invisible image the proxy answers late, because the columns are filled
//     by a fetch that the load event does not wait for. A pending subresource
//     is the one thing it does wait for.
//
// Not --virtual-time-budget, which is the usual answer to "shoot later":
// measured here, it never fires at all. Virtual time stops while a fetch is
// pending and /events is a stream that stays pending for as long as the board
// is up, so the budget is never spent and the browser hangs (90s, every run).
const SETTLE_PATH = '/__briefboard-settle';
const SETTLE_MS = 1500;
// A 1x1 transparent GIF: the smallest thing an <img> accepts.
const SETTLE_IMAGE = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
);

// Where the page says the snippet is done. Only requested when there is one, so
// a plain capture is the same sequence of requests it always was.
const RUN_PATH = '/__briefboard-ran';
// Where the page says the board's own Content-Security-Policy refused something
// (T-0399). A capture is the only place a policy that breaks the board shows at
// all: a header assertion proves the header, and the picture proves the layout,
// while a blocked fetch leaves both looking right.
const CSP_PATH = '/__briefboard-csp';
// A violation reported by a fetch that connect-src itself refuses would fire a
// violation of its own, and that is a loop. The cap is what bounds it; a policy
// broken that badly says so in the first few reports anyway.
const CSP_REPORT_LIMIT = 20;
// Where the page says how large its viewport actually turned out to be
// (T-0529). --window-size names an OUTER window and a window has a minimum
// width: asked for 390 CSS px this machine draws 504 and writes a 390px picture
// of it, which is a crop in which every line of text runs off the right-hand
// edge exactly the way a horizontal-overflow defect does. Two sessions read one
// that way before anybody measured the page. So the page is asked, and its
// answer — not the request — is what a capture reports.
const VIEWPORT_PATH = '/__briefboard-viewport';
// The board draws from a fetch, so its first paint is a burst of DOM mutations
// after DOMContentLoaded; this much quiet after one means it has finished.
const DRAW_QUIET_MS = 250;
// If no mutation ever comes the snippet runs anyway rather than failing on a
// board that drew instantly — the "changed nothing" check below is what still
// catches a snippet that hit an empty board.
const DRAW_MS = 15000;
// How long the snippet's effect has to reach the DOM. Everything the board
// opens is built synchronously, so this is a ceiling, not a wait.
const EFFECT_MS = 1500;

// The whole risk of --eval is running too early: `openTask('T-0007')` finds
// nothing while the columns are still empty, and the picture that comes out is
// of an undisturbed board, which reads as "the dialog looks fine". So the page
// decides when to run it, and says so:
//
//   - it waits for the board's own render — mutations, then DRAW_QUIET_MS of
//     none — not merely for DOMContentLoaded, which is before the fetch;
//   - it reports back, and the settle image is held until it does, so the load
//     event (and with it Chrome's --screenshot) cannot fire early;
//   - a snippet that throws is a failure, and so is one that leaves the DOM
//     untouched. The second is what makes `openTask('T-9999')` fail: the board
//     answers an id it does not have by doing nothing at all, and a picture of
//     that is evidence of the wrong thing.
//
// The snippet runs through indirect eval, in the page's global scope, which is
// where the board's own `openTask` and `render` live (one classic script, no
// module). The board's own policy has no 'unsafe-eval' and never should, so a
// snippet run is the one capture whose proxy adds it — see capturePolicy.
function captureRunnerSource(snippet, { drawMs = DRAW_MS, quietMs = DRAW_QUIET_MS, effectMs = EFFECT_MS } = {}) {
  return `(function(){
  var src=${JSON.stringify(snippet)},seen=0,last=0,told=0;
  function tell(q){try{fetch(${JSON.stringify(RUN_PATH)}+'?'+q)}catch(e){}}
  function done(err){
    if(told)return;told=1;
    tell(err?'error='+encodeURIComponent(String(err).split('\\n')[0].slice(0,300)):'ok=1');
  }
  var obs=new MutationObserver(function(){seen++;last=Date.now()});
  function drawn(){
    obs.observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});
    var deadline=Date.now()+${drawMs};
    var poll=setInterval(function(){
      var now=Date.now();
      if((seen&&now-last>=${quietMs})||now>=deadline){clearInterval(poll);fire()}
    },50);
  }
  function fire(){
    var before=seen;
    try{(0,eval)(src)}catch(e){obs.disconnect();done('the snippet threw: '+((e&&e.message)||e));return}
    var deadline=Date.now()+${effectMs};
    var poll=setInterval(function(){
      if(seen>before){clearInterval(poll);obs.disconnect();done(0);return}
      if(Date.now()>=deadline){
        clearInterval(poll);obs.disconnect();
        done('the snippet ran and changed nothing on the page: '+src);
      }
    },25);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',drawn);else drawn();
})()`;
}

// --click is sugar over --eval and nothing more, which is why it is a snippet
// rather than a second path through the runner. It refuses to be silent about a
// selector that matched nothing, where `querySelector(...)?.click()` would not.
function clickSnippet(selector) {
  return (
    `(function(){var el=document.querySelector(${JSON.stringify(selector)});` +
    `if(!el)throw new Error('no element matches ' + ${JSON.stringify(selector)});` +
    `el.click()})()`
  );
}

// The one script every capture injects: it sets the language before the page can
// read it, from T-0399 it also listens for the policy refusing something, and
// from T-0529 it measures the viewport it was actually given. The listener is in
// this script rather than one of its own because it has to be the first thing in
// <head> — a violation before it is registered is a violation nobody hears — and
// because a plain capture must stay one injected script.
//
// The size is sent at DOMContentLoaded rather than at load, because load is the
// event Chrome's --screenshot fires on and this has to be known before it: the
// settle image holds load open for at least SETTLE_MS after DOMContentLoaded, so
// the report has the whole of that to arrive in. Same-origin, so the board's own
// `connect-src 'self'` already covers it.
function preambleSource(lang) {
  return (
    `try{localStorage.setItem('lang',${JSON.stringify(lang)})}catch(e){}` +
    `var __bbCsp=0;` +
    `document.addEventListener('securitypolicyviolation',function(e){` +
    `if(__bbCsp++>=${CSP_REPORT_LIMIT})return;` +
    `try{fetch(${JSON.stringify(CSP_PATH)}+'?d='+encodeURIComponent(e.effectiveDirective||e.violatedDirective||'?')` +
    `+'&b='+encodeURIComponent(String(e.blockedURI||'inline').slice(0,200))` +
    `+'&l='+encodeURIComponent(String(e.lineNumber||0)))}catch(x){}});` +
    `function __bbSize(){try{fetch(${JSON.stringify(VIEWPORT_PATH)}+'?w='+window.innerWidth` +
    `+'&h='+window.innerHeight+'&r='+(window.devicePixelRatio||1))}catch(e){}}` +
    `if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',__bbSize);else __bbSize()`
  );
}

// Every inline script this file puts into the page, as the browser will see it —
// the same strings the tags below are built from, so the hashes capturePolicy
// takes of them cannot drift from what is actually served.
function injectedScriptSources(lang, snippet = null) {
  const sources = [preambleSource(lang)];
  // `</script>` inside a snippet would end this script tag and spill the rest
  // into the document as text; the parser looks for that byte sequence and does
  // not care that it is inside a JS string.
  if (snippet) sources.push(captureRunnerSource(snippet).replace(/<\/script/gi, '<\\/script'));
  return sources;
}

/**
 * The board's policy, widened by exactly what this capture injects (T-0399).
 *
 * The alternative was to strip the header the way content-length and etag are
 * stripped, and it is the wrong one: a capture under no policy is a capture that
 * cannot show a policy breaking the board, which is the one thing it is run for.
 * So the header stays and is extended, minimally and enumerably:
 *
 *   script-src   the hashes of the scripts above — the language/violation
 *                preamble always, the snippet runner when there is one.
 *   script-src   'unsafe-eval', ONLY for a snippet run, because the runner
 *                reaches the page's globals through indirect eval. A capture
 *                with no --eval/--click therefore runs under the board's policy
 *                with two hashes added and nothing loosened.
 *   img-src      'self', for the settle image this proxy serves. The board's own
 *                policy has no 'self' there: its only image is a data: favicon.
 *
 * Nothing else is touched, and a board that sends no policy still gets none.
 */
function capturePolicy(policy, { scripts = [], allowEval = false } = {}) {
  if (!policy) return policy;
  const directives = policy
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const tokens = part.split(/\s+/);
      return { name: tokens[0].toLowerCase(), tokens: tokens.slice(1) };
    });
  // A hash beside 'unsafe-inline' does not add to it, it REPLACES it: the
  // presence of a hash or a nonce makes the keyword inert. So a board whose
  // script-src is 'unsafe-inline' would have its own scripts blocked by this
  // proxy adding hashes to it — measured 2026-08-26 against a briefboard patched
  // to serve exactly that, which came back with lines 15 and 719 refused. A
  // policy that already permits inline needs nothing added for our scripts.
  const permitsInline = (directive) =>
    directive.tokens.some((t) => t.toLowerCase() === "'unsafe-inline'") &&
    !directive.tokens.some((t) => /^'(sha(256|384|512)-|nonce-)/i.test(t));
  const widen = (name, added) => {
    let directive = directives.find((d) => d.name === name);
    if (!directive) {
      // Absent means default-src governs this type, so widening it means
      // spelling that fallback out first — otherwise the added source would be
      // the only one and the widening would be a tightening.
      const fallback = directives.find((d) => d.name === 'default-src');
      if (!fallback) return;
      directive = { name, tokens: [...fallback.tokens] };
      directives.push(directive);
    }
    // The hashes go only where they would widen. 'unsafe-eval' still does, and
    // is unaffected by the presence or absence of a hash.
    const wanted = permitsInline(directive) ? added.filter((t) => !t.startsWith("'sha256-")) : added;
    // 'none' is only meaningful alone; beside a real source it is a parse error
    // in some browsers and ignored in the rest.
    directive.tokens = directive.tokens.filter((t) => t.toLowerCase() !== "'none'");
    for (const token of wanted) if (!directive.tokens.includes(token)) directive.tokens.push(token);
  };
  // Newlines collapsed first, for the reason measured in server/csp.js: the
  // browser hashes an inline block as the HTML parser hands it over, and that is
  // after CRLF has become LF. The scripts injected here are LF already, so this
  // changes nothing today and keeps the two hashers one rule rather than two.
  const scriptSources = scripts.map(
    (source) =>
      `'sha256-${createHash('sha256').update(source.replace(/\r\n?/g, '\n'), 'utf8').digest('base64')}'`
  );
  widen('script-src', allowEval ? [...scriptSources, "'unsafe-eval'"] : scriptSources);
  widen('img-src', ["'self'"]);
  return directives.map((d) => [d.name, ...d.tokens].join(' ')).join('; ');
}

function injectCapturePreamble(html, lang, snippet = null) {
  const [preamble, runnerSource] = injectedScriptSources(lang, snippet);
  const set = `<script>${preamble}</script>`;
  const head = html.indexOf('<head>');
  if (head === -1) throw new CliError('the board served a page with no <head> to set the language in');
  const withLang = html.slice(0, head + '<head>'.length) + set + html.slice(head + '<head>'.length);
  const runner = runnerSource ? `<script>${runnerSource}</script>` : '';
  const settle = `<img src="${SETTLE_PATH}" alt="" style="position:fixed;width:1px;height:1px;opacity:0">`;
  const bodyEnd = withLang.lastIndexOf('</body>');
  if (bodyEnd === -1) return withLang + runner + settle;
  return withLang.slice(0, bodyEnd) + runner + settle + withLang.slice(bodyEnd);
}

// The proxy is up for the seconds a capture takes and must reach the board it
// was started for and nothing else. `new URL(req.url, boardOrigin)` reads like
// that rule and is not it: a request line carries shapes that are not paths, and
// three of them take the base away. Measured against this proxy with a raw
// socket (T-0227, found by the review in T-0213), each of these reached a second
// local server instead of the board:
//
//   GET http://host/evil    absolute-form — the base is ignored outright
//   GET //host/evil         scheme-relative
//   GET /\host/evil         backslash, which WHATWG parses as a slash
//
// The last two begin with a slash, so "the target must start with /" is not the
// fix. The origin has to come from `boardOrigin` alone, with the request
// contributing a path and nothing else — which is what prefixing it with the
// board's own origin does: the authority is already parsed by then, and no shape
// of what follows can move it.
function proxyTargetFor(requestUrl, boardOrigin) {
  if (!requestUrl.startsWith('/')) return null;
  try {
    return new URL(new URL(boardOrigin).origin + requestUrl);
  } catch {
    return null;
  }
}

// A page that never reports back would hold the settle image, and with it the
// load event, until Chrome's own BROWSER_MS — 90 s of nothing. This is the same
// failure, found in a tenth of the time and with a message that says which part
// went quiet.
const RUN_REPORT_MS = 30000;

function startCaptureProxy(boardOrigin, lang, snippet = null) {
  // With no snippet there is nothing to wait for and nothing that can fail, so
  // the settle image is answered on its old timer and the run has its old
  // result before it starts.
  let outcome = snippet ? null : { ok: true };
  const waiting = [];
  let giveUp = null;
  const violations = [];
  let viewport = null;

  const sendSettle = (res, delayMs) => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'image/gif', 'Content-Length': SETTLE_IMAGE.length });
      res.end(SETTLE_IMAGE);
    }, delayMs).unref();
  };
  // A failed snippet gets no settling time: the picture is thrown away anyway,
  // and the only thing left to do is let the browser finish and exit.
  const settleDelay = () => (outcome && outcome.ok ? SETTLE_MS : 0);
  const finish = (result) => {
    if (outcome) return;
    outcome = result;
    if (giveUp) clearTimeout(giveUp);
    while (waiting.length) sendSettle(waiting.pop(), settleDelay());
  };

  const server = http.createServer((req, res) => {
    if (req.url === SETTLE_PATH) {
      if (outcome) {
        sendSettle(res, settleDelay());
        return;
      }
      waiting.push(res);
      giveUp ||= setTimeout(
        () => finish({ ok: false, error: `the page never reported that the snippet had run (${RUN_REPORT_MS}ms)` }),
        RUN_REPORT_MS
      ).unref();
      return;
    }
    if (req.url.startsWith(`${VIEWPORT_PATH}?`)) {
      const query = new URLSearchParams(req.url.slice(VIEWPORT_PATH.length + 1));
      const positive = (name) => {
        const n = Number(query.get(name));
        return Number.isFinite(n) && n > 0 ? n : null;
      };
      const width = positive('w');
      const height = positive('h');
      // The first report is the one kept. A second could only come from a
      // reload, and that is a different page from the one being photographed.
      if (width && height && !viewport) viewport = { width, height, ratio: positive('r') || 1 };
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url.startsWith(`${CSP_PATH}?`)) {
      const query = new URLSearchParams(req.url.slice(CSP_PATH.length + 1));
      violations.push({
        directive: query.get('d') || '?',
        blocked: query.get('b') || 'inline',
        line: Number(query.get('l')) || 0,
      });
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === RUN_PATH || req.url.startsWith(`${RUN_PATH}?`)) {
      const query = new URLSearchParams(req.url.slice(RUN_PATH.length + 1));
      const error = query.get('error');
      finish(error ? { ok: false, error } : { ok: true });
      res.writeHead(204);
      res.end();
      return;
    }
    const target = proxyTargetFor(req.url, boardOrigin);
    if (!target) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('the capture proxy serves the board it was started for, and only by path\n');
      return;
    }
    const upstream = http.request(
      target,
      { method: req.method, headers: { ...req.headers, host: target.host } },
      (from) => {
        if (!/^text\/html/.test(from.headers['content-type'] || '')) {
          res.writeHead(from.statusCode, from.headers);
          from.pipe(res);
          return;
        }
        const chunks = [];
        from.on('data', (chunk) => chunks.push(chunk));
        from.on('end', () => {
          const body = injectCapturePreamble(
            Buffer.concat(chunks).toString('utf8'),
            lang,
            snippet ? snippet.source : null
          );
          const headers = { ...from.headers };
          // Kept and widened rather than dropped: the whole point of looking at
          // the board through a browser is to see the policy working (T-0399).
          if (headers['content-security-policy']) {
            headers['content-security-policy'] = capturePolicy(headers['content-security-policy'], {
              scripts: injectedScriptSources(lang, snippet ? snippet.source : null),
              allowEval: Boolean(snippet),
            });
          }
          // The body is no longer the one these describe, and it is re-framed
          // here as one buffer — a `transfer-encoding: chunked` left in place
          // beside the content-length below is a response no HTTP client
          // accepts (Chrome tolerated it; undici, correctly, does not).
          delete headers['content-length'];
          delete headers['transfer-encoding'];
          delete headers.etag;
          res.writeHead(from.statusCode, { ...headers, 'content-length': Buffer.byteLength(body) });
          res.end(body);
        });
      }
    );
    // /api/events is a stream that only ends when one side goes away, and the
    // capture ends by taking both away — so an error here is the normal way a
    // proxied request finishes, not a reason to bring the script down.
    upstream.on('error', (err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`board unreachable: ${err.message}`);
    });
    res.on('error', () => upstream.destroy());
    req.pipe(upstream);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/`,
        // null while the page has not spoken — which after a capture means it
        // never did, and is a failure of its own.
        snippetResult: () => outcome,
        // Every Content-Security-Policy refusal the page reported, in the order
        // the browser fired them. Best-effort by construction: it hears nothing
        // after the browser is gone, and nothing at all from a browser too old
        // for the securitypolicyviolation event.
        violations: () => violations.slice(),
        // The viewport the page measured for itself, or null if it never said —
        // which is what a stubbed capture that fetches the HTML without running
        // any of it leaves behind, and is reported as "not measured" rather
        // than filled in from the request (T-0529).
        viewport: () => (viewport ? { ...viewport } : null),
        // /api/events is an open stream that never ends on its own, so the
        // close has to take the sockets with it.
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

// A browser that has just gone can still hold handles inside its profile, and
// the removal then fails with EPERM even with `force`. One attempt was the old
// answer, on the grounds that a poll would make every capture wait for tidiness
// it does not need. Remeasured for T-0265 on 2026-08-17 (Windows 11, node
// v24.18.0, Chrome 151.0.7922.138), over the two ways a capture ends:
//
//   the browser finished by itself   22 captures, held 0 times, one attempt each
//                                    (10 idle, 12 under four concurrent captures)
//   the browser had to be killed     20 runs, held 13 times, EPERM every time,
//                                    and gone on a retry in all 13: 2-14
//                                    attempts, 104-518 ms
//
// So the poll costs an ordinary capture nothing — it never loops — and the case
// it recovers is the one that produced the whole leak: the three profiles found
// standing in %TEMP% had each lived 91 s, which is BROWSER_MS, so all three are
// the timeout path below removing a Chrome's profile a millisecond after
// SIGKILLing it.
//
// 2 s is about four times the longest wait measured, and it is spent after the
// picture is written, on a capture that has already failed. It is not
// tests/helpers/rm.js, which waits the same way for teardowns: this file is
// shipped to users in the npm package and a test helper is not.
const PROFILE_RM_BUDGET_MS = 2000;
const PROFILE_RM_POLL_MS = 25;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rmTree = (dir) => fs.rmSync(dir, { recursive: true, force: true });

// Answers whether the directory is gone rather than throwing: a temporary
// directory that will not go is not worth failing a finished capture for. `rm`
// is injectable because the EPERM this waits out only happens on Windows, and
// the waiting has to be testable where it does not (tests/screenshot-cli.test.js).
async function removeProfile(profile, { budgetMs = PROFILE_RM_BUDGET_MS, rm = rmTree } = {}) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      rm(profile);
      return true;
    } catch {
      if (Date.now() >= deadline) return false;
      await sleep(PROFILE_RM_POLL_MS);
    }
  }
}

// Every profile this process has made and not yet got rid of. The removal in
// capture()'s `finally` below is the normal path and covers a capture that
// failed or threw; this set is for the endings that never reach a `finally` at
// all, and installProfileCleanup is where it is read.
const liveProfiles = new Set();

// A hard kill is not one of those endings and cannot be made into one. Measured
// 2026-08-17 (Windows 11, node v24.18.0): a process killed with
// `process.kill(pid,'SIGINT')`, with 'SIGTERM' or with `taskkill /t /f` ran none
// of its handlers in all three cases — the process is terminated outright, and
// on Windows that is every kill there is. So a capture killed that way leaves
// its `briefboard-shot-` profile standing, and nothing in this file can change
// it. The wrapper next door solved the same leak by having no artifact at all
// (T-0276); that is closed to a screenshot, because Chrome must be handed a real
// `--user-data-dir`. What is below narrows the leak; it does not close it.
function installProfileCleanup() {
  // `exit` covers every way this process can still act on its own end —
  // measured on node v24.18.0: the normal end, `process.exit`, a throw, a throw
  // out of a timer, an unhandled rejection. It must be synchronous, so it is a
  // bare rmSync and not removeProfile's poll: a hook cannot await, and by the
  // time one is reached the poll has already had whatever chance it was going
  // to get.
  process.on('exit', () => {
    for (const profile of liveProfiles) {
      try {
        rmTree(profile);
      } catch {
        /* the process is on its way out; there is nobody left to tell */
      }
    }
  });
  // A signal is not covered by that hook: unhandled it is fatal on the spot and
  // no handler of ours runs, and handled the process has to end itself for the
  // hook to be reached. 128+n is the shell's own code for "killed by this
  // signal", so a capture ended here still looks to its caller like one that
  // never listened. Unreachable on Windows, per the measurement above.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    process.on(signal, () => process.exit(128 + (os.constants.signals[signal] || 0)));
  }
}

// One line naming the path and the reason, because a wrong --browser is fixable
// from the message alone and nothing about it is explained by our call frames.
function unstartableMessage(browser, err) {
  return `${browser} could not be started: ${err.code || err.message} — check that it is the browser executable itself`;
}

// A spawn that never happens reaches us in two shapes, and only one of them is
// an event. Measured on node v24.18.0 (Windows 11): a path that is not a program
// at all throws out of spawn() synchronously — EFTYPE for a .json, UNKNOWN for a
// .exe that is not one — while ENOENT, EACCES, EAGAIN, EMFILE and ENFILE arrive
// later as an 'error' event on the child. Neither shape ever produces an 'exit',
// so waiting for one would only spend BROWSER_MS. This is the synchronous half;
// capture() listens for the other.
function spawnBrowser(browser, args) {
  try {
    return spawn(browser, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    throw new CliError(unstartableMessage(browser, err));
  }
}

async function capture({ browser, url, out, width, height }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'briefboard-shot-'));
  liveProfiles.add(profile);
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    `--screenshot=${out}`,
    url,
  ];
  // Chrome refuses to start as root without it, which is the ordinary case in a
  // container. The only page it opens is the board we just started on loopback.
  if (process.getuid && process.getuid() === 0) args.unshift('--no-sandbox');

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.rmSync(out, { force: true });
  let noise = '';
  try {
    const proc = spawnBrowser(browser, args);
    proc.stdout.on('data', (chunk) => {
      noise += chunk;
    });
    proc.stderr.on('data', (chunk) => {
      noise += chunk;
    });
    // The other half of the two shapes above, and the reason spawnBrowser covers
    // only one of them: an 'error' with no listener on a ChildProcess is thrown
    // by node itself, so without this the stack lands on the user (T-0288).
    const failedToStart = new Promise((_, reject) => {
      proc.once('error', (err) => reject(new CliError(unstartableMessage(browser, err))));
    });
    try {
      await Promise.race([waitForExit(proc, BROWSER_MS), failedToStart]);
    } catch (err) {
      // A browser that never started is a different ending from one that started
      // and would not stop: there is no process to kill, and "did not finish"
      // would name the wrong one. Its own message is already written.
      if (err instanceof CliError) throw err;
      proc.kill('SIGKILL');
      throw new CliError(`${path.basename(browser)} did not finish: ${err.message}`);
    }
  } finally {
    // Polled, not attempted once, and never `maxRetries`: measured in T-0195,
    // that option throws EPERM after 1 ms and spends none of the budget it
    // names. The measurement the poll rests on is above removeProfile.
    //
    // Dropped from the set only once it is really gone: a profile the budget ran
    // out on is still there, and the exit hook is the one attempt left.
    if (await removeProfile(profile)) liveProfiles.delete(profile);
  }
  if (!fs.existsSync(out)) {
    throw new CliError(`${path.basename(browser)} wrote no image to ${out}\n${noise.trim().slice(-2000)}`);
  }
}

// A png says how big it is in its own first 24 bytes: an 8-byte signature, then
// the length and type of the first chunk, which the format requires to be IHDR,
// then the width and height as big-endian 32-bit integers. Read rather than
// assumed from --width, because "the number that was asked for is not the
// number that came out" is the whole of T-0529, and a check built on the
// request would inherit exactly the defect it is meant to catch.
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_HEADER_BYTES = 24;

function pngSize(file) {
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      head = Buffer.alloc(PNG_HEADER_BYTES);
      if (fs.readSync(fd, head, 0, PNG_HEADER_BYTES, 0) < PNG_HEADER_BYTES) return null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  if (!head.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (head.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/**
 * Whether part of the board is outside the picture (T-0529).
 *
 * `requested` is what --width/--height asked for, `page` is what the page
 * measured for itself, `image` is the png's own IHDR. The rule is one strict
 * inequality between two MEASURED pixel counts:
 *
 *   the page came out wider than the picture  ->  the right of it was cut off
 *
 * and there is deliberately no tolerance on either side of it. That is worth
 * being explicit about, because a capture loses ~18px to the window frame at
 * EVERY width — 1440 asked for, 1422 laid out, measured at every width from 522
 * up on Windows 11 — and a rule with a tolerance would have to say how much of
 * that is "close enough". This one does not have to, because the frame's
 * shortfall has the OPPOSITE SIGN: it makes the page narrower than the picture,
 * so nothing of the board is missing and the inequality cannot be crossed by it
 * at any width. The only thing that crosses it is a window the browser refused
 * to make as narrow as asked, which is precisely the case that manufactures a
 * false overflow defect. A tolerance here would be a constant bounding the
 * window frame while claiming to bound the crop — one population justified by
 * another, which is the mistake this card exists to stop.
 *
 * Width only, and height deliberately not: a board is normally taller than its
 * viewport and scrolls, so a page taller than the picture is the ordinary case
 * and carries no signal at all. Sideways it is the reverse — the board is built
 * to fit the width it is given, so a page wider than the picture means the
 * width was not the one that was asked for.
 */
function viewportVerdict({ requested, page, image }) {
  if (!page) return { crop: null };
  // The png counts device pixels and the page counts CSS pixels. They are the
  // same thing at ratio 1, which is every capture this tool takes because it
  // passes no scale-factor flag; dividing says so instead of relying on it.
  const imageWidth = image ? Math.round(image.width / page.ratio) : requested.width;
  if (page.width <= imageWidth) return { crop: null };
  return {
    crop: {
      requested: requested.width,
      page: page.width,
      image: imageWidth,
      hidden: page.width - imageWidth,
    },
  };
}

// The success line. It names the viewport the page reported and, when that is
// not what was asked for, both — so a reader of the log knows which of the two
// numbers the picture is of.
function capturedLine(lang, requested, page) {
  if (!page) {
    return (
      `briefboard: captured the board at ${requested.width}x${requested.height} as requested, lang=${lang}` +
      ' — the page did not report the viewport it got'
    );
  }
  const asked =
    page.width === requested.width && page.height === requested.height
      ? ''
      : ` (asked for ${requested.width}x${requested.height})`;
  return `briefboard: captured the board at ${page.width}x${page.height}, lang=${lang}${asked}`;
}

// The half that misled two sessions is the second paragraph, and it is why this
// message is long: a person looking at the picture has to be told that its
// right-hand edge is a cut and not a defect, before they draw the obvious
// conclusion from it.
function cropMessage(crop, { kept }) {
  return [
    `--width ${crop.requested} was not honoured: the browser would not open a window that narrow, so the`,
    `board was laid out at ${crop.page} CSS px while the picture is ${crop.image} px wide. The rightmost`,
    `${crop.hidden} px of the board are outside it.`,
    'Read that before you read the image: text running off its right-hand edge is where the',
    'picture was cut, not a horizontal-overflow defect in the board.',
    kept
      ? 'The picture was kept because --allow-crop was given.'
      : `No picture was kept. Ask for --width ${crop.page} or wider, or pass --allow-crop to take the` +
        ' crop knowing what it is.',
  ].join('\n');
}

async function run({
  argv = process.argv.slice(2),
  env = process.env,
  capture: takeShot = capture,
  log = console.log,
  warn = console.error,
} = {}) {
  const opts = parseOptions(argv);
  if (opts.help) {
    log(USAGE);
    return null;
  }
  // Before the board, not after: a missing browser is the one failure that
  // makes everything else pointless, and it costs nothing to find out first.
  const browser = resolveBrowser(opts.browser, browserCandidates(env));

  const board = startBoard(env);
  let result;
  try {
    const port = await board.port;
    const proxy = await startCaptureProxy(`http://127.0.0.1:${port}/`, opts.lang, opts.snippet);
    let ran;
    let refused;
    let page;
    try {
      await takeShot({
        browser,
        url: proxy.url,
        out: opts.out,
        width: opts.width,
        height: opts.height,
      });
    } finally {
      ran = proxy.snippetResult();
      refused = proxy.violations();
      page = proxy.viewport();
      await proxy.close();
    }
    // The picture is removed rather than kept with a warning: what it shows is
    // a board the instruction never reached, and a file like that is read later
    // as evidence of whatever it was asked for (T-0281).
    if (opts.snippet && !(ran && ran.ok)) {
      fs.rmSync(opts.out, { force: true });
      const why = (ran && ran.error) || 'the page never reported that the snippet had run';
      throw new CliError(`${opts.snippet.flag} did not take effect, so no picture was kept: ${why}`);
    }
    const requested = { width: opts.width, height: opts.height };
    const { crop } = viewportVerdict({ requested, page, image: pngSize(opts.out) });
    // The rule --eval already has, applied to the other way a capture can be of
    // something other than what was asked for: the picture is removed, because
    // a file like that is read later as evidence of the width in its name and
    // the log that would have explained it is long gone. --allow-crop is how to
    // ask for it anyway, and is the whole reason the failure is not a dead end.
    if (crop && !opts.allowCrop) {
      fs.rmSync(opts.out, { force: true });
      throw new CliError(cropMessage(crop, { kept: false }));
    }
    result = {
      file: opts.out,
      port,
      lang: opts.lang,
      requested,
      viewport: page,
      crop,
      violations: refused,
    };
  } finally {
    await stopBoard(board.proc);
  }
  log(capturedLine(opts.lang, result.requested, result.viewport));
  // Loud, on stderr, and only reachable with --allow-crop: without it the run
  // has already failed above with this same text.
  if (result.crop) warn(`briefboard: ${cropMessage(result.crop, { kept: true })}`);
  // Printed either way, and never silently: "no violation" is a result a caller
  // needs stated, and a picture of a board whose fetches were refused looks
  // exactly like a picture of an empty one (T-0399).
  if (result.violations.length === 0) {
    log('briefboard: the page reported no Content-Security-Policy violation');
  } else {
    log(`briefboard: the page reported ${result.violations.length} Content-Security-Policy violation(s):`);
    for (const v of result.violations) log(`  ${v.directive} refused ${v.blocked}${v.line ? ` (line ${v.line})` : ''}`);
  }
  log(result.file);
  return result;
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  // Only when this file IS the script. Imported, it is a guest in somebody
  // else's process, and a SIGINT handler installed there would swallow the
  // Ctrl-C that stops its owner — in the test suite, the one that stops the run.
  installProfileCleanup();
  run().catch((err) => {
    if (err instanceof CliError) {
      console.error(`briefboard: ${err.message}`);
    } else {
      console.error(`briefboard: ${err.stack || err.message}`);
    }
    process.exit(1);
  });
}

export {
  CliError,
  LANGS,
  capturedLine,
  cropMessage,
  pngSize,
  viewportVerdict,
  VIEWPORT_PATH,
  browserCandidates,
  capturePolicy,
  captureRunnerSource,
  clickSnippet,
  findBrowser,
  noBrowserMessage,
  injectCapturePreamble,
  injectedScriptSources,
  CSP_PATH,
  RUN_PATH,
  SETTLE_PATH,
  proxyTargetFor,
  removeProfile,
  startCaptureProxy,
  run,
};
