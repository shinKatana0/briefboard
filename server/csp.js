'use strict';

/**
 * The board's Content-Security-Policy, computed from the page it protects (T-0399).
 *
 * What the policy is FOR. A hole in ui/index.html is not a defacement: script
 * that runs in the board's origin passes hostAllowed() and sameOrigin(), and
 * POST /api/task/:id/start dispatches a coding agent into a worktree. T-0387
 * closed the hole that existed by escaping every file-sourced value; this bounds
 * the next one. It is the second layer, not the fix.
 *
 * Why hashes and not a nonce. Measured on 2026-08-26: ui/index.html has three
 * inline blocks (two <script>, one <style>) and zero inline event handlers, so a
 * script-src without 'unsafe-inline' is reachable at all — a page full of
 * onclick= attributes could not have one. The server already caches the file
 * keyed on mtime, so the hashes cost one sha256 per block per cache fill and
 * require no change to the markup: the file stays a file, openable from disk,
 * with no per-response nonce to stamp into it (which would also have made the
 * mtime+size ETag a lie).
 */

const { createHash } = require('node:crypto');

/**
 * A CSP hash source for the text of one inline block.
 *
 * The browser hashes the element's text content AS PARSED, and HTML parsing
 * normalises newlines before anything else sees them: every CRLF and every lone
 * CR in the input stream becomes a single LF. So the hash is not over the bytes
 * on the wire — it is over those bytes with the line endings collapsed.
 *
 * That distinction is not theoretical here. This repository checks out with
 * core.autocrlf, so ui/index.html has CRLF endings in a working tree on Windows,
 * and hashing the served slice verbatim produced three hashes that matched
 * nothing. Measured 2026-08-26, Chrome 151 against a real board — the page came
 * back with its own two scripts and its own stylesheet refused:
 *
 *   script-src-elem refused inline (line 15)
 *   style-src-elem  refused inline (line 32)
 *   script-src-elem refused inline (line 719)
 *
 * A header assertion would have called that policy correct, which is why the
 * browser run is part of this card and not a courtesy.
 */
function hashSource(text) {
  const parsed = text.replace(/\r\n?/g, '\n');
  return `'sha256-${createHash('sha256').update(parsed, 'utf8').digest('base64')}'`;
}

/**
 * The text content of every `<tag>...</tag>` element in `html`, in order.
 *
 * Non-greedy to the first closing tag, which is what the HTML parser does inside
 * a raw-text element: the first `</script` ends the block whatever the JS around
 * it looks like. The `\b` is what keeps `<styleSheet ...>` — which appears
 * inside a JS string in the page — from being read as a `<style>` element.
 */
function inlineBlocks(html, tag) {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`, 'gi');
  const out = [];
  for (let m = re.exec(html); m; m = re.exec(html)) out.push(m[1]);
  return out;
}

/**
 * The policy for one HTML body.
 *
 * Every allow-list below is short because it was enumerated from the page rather
 * than guessed, and the three deny directives at the end are there because
 * `default-src` does not cover them:
 *
 *   default-src 'none'   everything not named below — objects, frames, fonts,
 *                        workers, manifests, media — is refused outright.
 *   script-src           the hashes of the page's own two blocks and nothing
 *                        else. No 'unsafe-inline', no 'unsafe-eval'. This is the
 *                        directive the card exists for; the rest is depth.
 *   style-src            the hash of the one <style> block. Element styles only.
 *   style-src-attr       the page builds seven `style="..."` attributes inside
 *                        innerHTML templates (three of them interpolating a
 *                        status colour), and a hash cannot cover an attribute.
 *                        This is the one loosening in the policy, and it is
 *                        spelled as its own directive on purpose: written as
 *                        `style-src '<hash>' 'unsafe-inline'` the keyword would
 *                        be IGNORED next to a hash, and the attributes would be
 *                        blocked in every modern browser. Removing those seven
 *                        sites so this can go is T-0446.
 *   img-src data:        the only image the page loads is its favicon, a
 *                        data:image/svg+xml URI in <link rel="icon">.
 *   connect-src 'self'   every fetch() target in the page is an absolute path,
 *                        and EventSource('/events') is the SSE stream. Both are
 *                        governed by this directive; get it wrong and the board
 *                        goes quiet rather than visibly broken.
 *   form-action 'none'   the page's two <form>s are submitted by JS after
 *                        preventDefault(), never natively. An injected form that
 *                        posts elsewhere is what this refuses.
 *   base-uri 'none'      an injected <base> would repoint every relative fetch
 *                        in the page, which connect-src alone would not stop.
 *   frame-ancestors      a page on the internet can frame http://127.0.0.1:PORT
 *                        even though it cannot read it, and the board has a
 *                        button that starts an agent. Not covered by default-src.
 */
function contentSecurityPolicy(html) {
  const scripts = inlineBlocks(html, 'script').map(hashSource);
  const styles = inlineBlocks(html, 'style').map(hashSource);
  return [
    "default-src 'none'",
    `script-src ${scripts.join(' ')}`,
    `style-src ${styles.join(' ')}`,
    "style-src-attr 'unsafe-inline'",
    'img-src data:',
    "connect-src 'self'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

module.exports = { contentSecurityPolicy, hashSource, inlineBlocks };
