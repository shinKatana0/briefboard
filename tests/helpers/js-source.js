'use strict';

// Reading a JavaScript source for a pattern without reading its own prose as
// code (T-0138). `tests/suite-hygiene.test.js` matched `fetch(` over raw text,
// so a file that merely NAMED the idiom in a comment was required to import the
// bounded fetch — and a helper's comment had to be reworded to get the suite
// green.
//
// Deleting `//.*` with a regex is not the fix: `'http://host'` would lose its
// tail and take real code on that line with it. Telling a comment from a string
// from a regex literal needs a scanner, so here is a small one over exactly
// those four forms — enough for the sources in tests/, and no parser to install.
//
// A template literal is two things at once, and T-0533 is what reading it as
// one cost. Between its holes it is string CONTENT: the browser snippets in
// tests/attention-browser.test.js are written that way, and a `//` line in one
// of them is prose the enclosing file never runs as code — taken whole, its
// `fetch()` read as a call and turned `main` red for a file that makes no
// request at all. Inside `${...}` it is CODE: `${await fetch(url)}` is a real
// call, and emptying the literal wholesale to fix the first case would hide it.
// So the two halves are separated and each is treated as what it is.

// After one of these a `/` is division; anywhere else it opens a regex literal.
// This is what keeps the apostrophes in /'[^']*'/ from being read as a string.
const AFTER_VALUE = /[\w$)\]]/;

function endOfString(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') i += 2;
    else if (text[i] === quote) return i + 1;
    else i++;
  }
  return text.length;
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

/**
 * One template literal, from its opening backtick. The text between its holes
 * is a string — blanked to spaces under `emptyStrings`, which keeps the line
 * breaks and the offsets of everything after it — and each `${...}` is handed
 * back to the scanner as the code it is. Reading the holes is also what lets a
 * template nest: a backtick inside `${...}` used to end the outer literal early.
 */
function template(text, start, opts) {
  const blank = (part) => (opts.emptyStrings ? part.replace(/[^\n]/g, ' ') : part);
  let out = '`';
  let chunk = start + 1;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
    } else if (ch === '`') {
      return { out: `${out}${blank(text.slice(chunk, i))}\``, end: i + 1 };
    } else if (ch === '$' && text[i + 1] === '{') {
      const hole = scan(text, i + 2, opts, true);
      out += `${blank(text.slice(chunk, i))}\${${hole.out}}`;
      i = hole.end + 1;
      chunk = i;
    } else {
      i++;
    }
  }
  return { out: out + blank(text.slice(chunk, i)), end: text.length };
}

/**
 * The scanner itself. With `untilBrace` it stops at the `}` that closes a
 * template's hole instead of at the end of the text, so a hole is read by the
 * same code that reads a whole file — braces, strings, regexes and all.
 */
function scan(text, start, opts, untilBrace = false) {
  let out = '';
  let prev = '';
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    const two = text.slice(i, i + 2);
    if (two === '//') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl;
    } else if (two === '/*') {
      const end = text.indexOf('*/', i + 2);
      out += text.slice(i, end === -1 ? text.length : end + 2).replace(/[^\n]/g, ' ');
      i = end === -1 ? text.length : end + 2;
    } else if (ch === '`') {
      const literal = template(text, i, opts);
      out += literal.out;
      i = literal.end;
      prev = ')';
    } else if (ch === "'" || ch === '"') {
      const end = endOfString(text, i);
      out += opts.emptyStrings ? ch + ch : text.slice(i, end);
      i = end;
      prev = ')';
    } else if (ch === '/' && !AFTER_VALUE.test(prev)) {
      const end = endOfRegex(text, i);
      out += text.slice(i, end);
      i = end;
      prev = ')';
    } else {
      if (untilBrace && ch === '{') depth++;
      else if (untilBrace && ch === '}') {
        if (depth === 0) return { out, end: i };
        depth--;
      }
      out += ch;
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
  }
  return { out, end: text.length };
}

/**
 * The source with every comment removed — including one written inside a
 * template literal, where it is prose the enclosing file never runs. With
 * `{ emptyStrings: true }` the body of a '…', "…" or `…` literal goes too, so a
 * pattern quoted inside a message counts as a mention rather than a use; what a
 * template's `${...}` holds is code and stays either way. Offsets are not
 * preserved; line breaks are.
 */
function stripProse(text, { emptyStrings = false } = {}) {
  return scan(text, 0, { emptyStrings }).out;
}

module.exports = { stripProse };
