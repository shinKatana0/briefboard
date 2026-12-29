'use strict';

// Reading the template literals of ui/index.html the way the browser will
// (T-0387). `tests/helpers/js-source.js` cannot be used for this: what it
// returns is a source with its prose taken out, and the guard here needs the
// STRUCTURE — which text sits between which holes, and where each hole is. The
// two now read a template the same way, holes and nesting included (T-0533);
// what differs is what they hand back.
//
// So this is a small scanner over the four forms that can swallow a backtick:
// a comment, a '…' or "…" string, a /…/ regex, and a nested template. All four
// are live in that file: esc() matches /[&<>"]/ and md() splits on /```/, and
// either one derails a naive reader.
//
// What it returns is the shape the guard needs and no more: every template, the
// literal text around its holes, and every hole with the text of its expression
// and where the hole sits — inside an attribute value or between tags.

// After one of these a `/` is division; anywhere else it opens a regex literal.
const AFTER_VALUE = /[\w$)\]]/;

function endOfString(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') i += 2;
    else if (text[i] === quote) return i + 1;
    else i++;
  }
  throw new Error(`unterminated string at offset ${start}`);
}

function endOfRegex(text, start) {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') i += 2;
    else if (ch === '\n') return i;
    else if (inClass) {
      if (ch === ']') inClass = false;
      i++;
    } else if (ch === '[') {
      inClass = true;
      i++;
    } else if (ch === '/') {
      i++;
      while (i < text.length && /[a-z]/.test(text[i])) i++;
      return i;
    } else i++;
  }
  return text.length;
}

// The offset of the `}` that closes a `${` whose contents start at `i`.
function endOfHole(text, i) {
  let depth = 0;
  let prev = '';
  while (i < text.length) {
    const ch = text[i];
    const two = text.slice(i, i + 2);
    if (two === '//') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl;
      continue;
    }
    if (two === '/*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = endOfString(text, i);
      prev = ')';
      continue;
    }
    if (ch === '`') {
      i = readTemplate(text, i).end;
      prev = ')';
      continue;
    }
    if (ch === '/' && !AFTER_VALUE.test(prev)) {
      i = endOfRegex(text, i);
      prev = ')';
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      if (depth === 0) return i;
      depth--;
    }
    if (!/\s/.test(ch)) prev = ch;
    i++;
  }
  throw new Error('unterminated ${ in a template literal');
}

// One template literal starting at the backtick `start`. `chunks` are the
// literal pieces in order, `holes` the `${...}` between them, so chunks.length
// is always holes.length + 1.
function readTemplate(text, start) {
  let i = start + 1;
  const chunks = [''];
  const holes = [];
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      chunks[chunks.length - 1] += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '`') return { start, end: i + 1, chunks, holes };
    if (ch === '$' && text[i + 1] === '{') {
      const close = endOfHole(text, i + 2);
      holes.push({ text: text.slice(i + 2, close), start: i + 2 });
      chunks.push('');
      i = close + 1;
      continue;
    }
    chunks[chunks.length - 1] += ch;
    i++;
  }
  throw new Error(`unterminated template literal at offset ${start}`);
}

/** Every template literal in `src`, at any nesting depth, in source order. */
function templates(src) {
  const found = [];
  const walk = (text, offset) => {
    let i = 0;
    let prev = '';
    while (i < text.length) {
      const ch = text[i];
      const two = text.slice(i, i + 2);
      if (two === '//') {
        const nl = text.indexOf('\n', i);
        i = nl === -1 ? text.length : nl;
        continue;
      }
      if (two === '/*') {
        const end = text.indexOf('*/', i + 2);
        i = end === -1 ? text.length : end + 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        i = endOfString(text, i);
        prev = ')';
        continue;
      }
      if (ch === '`') {
        const tpl = readTemplate(text, i);
        // Offsets are rebased onto the whole source as the walk descends, so a
        // hole three templates deep still reports the line a reader can open.
        found.push({
          start: tpl.start + offset,
          end: tpl.end + offset,
          chunks: tpl.chunks,
          holes: tpl.holes.map((hole) => ({ text: hole.text, start: hole.start + offset })),
        });
        for (const hole of tpl.holes) walk(hole.text, offset + hole.start);
        i = tpl.end;
        prev = ')';
        continue;
      }
      if (ch === '/' && !AFTER_VALUE.test(prev)) {
        i = endOfRegex(text, i);
        prev = ')';
        continue;
      }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
  };
  walk(src, 0);
  return found;
}

// A template that builds markup. Matched on the literal text only — a hole's
// value is never what makes a template HTML.
const TAG_RE = /<\/?[a-z][a-z0-9-]*[\s>/]/i;

/**
 * Which quoting a hole sits in, judged by the literal text right in front of
 * it. Only three answers matter to the guard, and all three are decided by the
 * last characters of that text:
 *   - `attr-unquoted` — `<b data-x=${v}>`: any space in the value ends it, so
 *     even an escaped value can add an attribute;
 *   - `attr-single` — `<b title='${v}'>`: esc() does not escape `'`, so the
 *     value can close the attribute and open another;
 *   - `open` — everything else, where esc() is sufficient.
 * Nothing here needs to tell text from a double-quoted attribute: esc() covers
 * both, and a scanner that claimed to know would be guessing at the tag state
 * of a fragment that starts mid-tag.
 */
function holeContext(before) {
  const tail = before.replace(/\s+$/, '');
  if (/=$/.test(tail)) return 'attr-unquoted';
  if (/='$/.test(tail)) return 'attr-single';
  return 'open';
}

/**
 * Every hole of every HTML-producing template in `src`, with the expression's
 * text, its 1-based line, and its quoting context. Nested templates are
 * reported as their own entries, so a hole inside a hole is scanned once, on
 * its own terms.
 */
function htmlHoles(src) {
  const out = [];
  const lineOf = (offset) => src.slice(0, offset).split('\n').length;
  for (const tpl of templates(src)) {
    if (!TAG_RE.test(tpl.chunks.join(''))) continue;
    tpl.holes.forEach((hole, i) => {
      out.push({
        expr: hole.text.replace(/\s+/g, ' ').trim(),
        line: lineOf(hole.start),
        context: holeContext(tpl.chunks[i]),
      });
    });
  }
  return out;
}

module.exports = { templates, htmlHoles, TAG_RE, readTemplate };
