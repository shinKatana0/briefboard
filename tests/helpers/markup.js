'use strict';

// Reading ONE element's attributes out of the shipped markup, so a test can
// assert that an attribute is there without pinning the order of its
// neighbours.
//
// Both tests/kanban-regression.test.js and tests/attention-view.test.js matched
// `<section class="attention" id="attention" hidden>` verbatim to claim that the
// attention region ships hidden. That regex requires `hidden` to be the LAST
// attribute with `>` right after it, so every attribute added to the element
// failed an assertion about none of them — and it chose a design once: T-0520
// gave the region an accessible name with `aria-labelledby`, both assertions
// went red in files that card was told not to edit, and the name moved into JS
// to get the suite green. T-0527 is that repair.

/**
 * The attributes of the first `<tag ... id="id" ...>` in `html`, as a map from
 * lowercased name to value. A bare attribute maps to the empty string, which is
 * what the DOM reports for one too. Returns null when there is no such element.
 *
 * The opening tag is found by scanning to the first `>`, so an attribute VALUE
 * containing `>` would end it early. Nothing in ui/index.html writes one, and a
 * caller that needs to survive that wants a parser rather than this.
 */
function tagAttributes(html, tag, id) {
  const found = html.match(new RegExp(`<${tag}\\b[^>]*\\bid="${id}"[^>]*>`));
  if (!found) return null;
  const attrs = {};
  const body = found[0].slice(tag.length + 1, -1);
  for (const m of body.matchAll(/([A-Za-z_:][-\w:.]*)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g)) {
    attrs[m[1].toLowerCase()] = m[2] ? m[2].replace(/^["']|["']$/g, '') : '';
  }
  return attrs;
}

module.exports = { tagAttributes };
