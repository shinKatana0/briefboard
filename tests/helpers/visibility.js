'use strict';

// ONE instrument for the claim "a person can see this", shared by the two
// browser files (T-0538).
//
// `checkVisibility()` in its default form — every option OFF — answers about
// layout and about content-visibility, and about nothing else. Probed directly
// in a real Chrome on 2026-09-07 rather than read about:
//
//   visibility: hidden   bare call TRUE    all three options false
//   opacity: 0           bare call TRUE    all three options false
//   display: none        bare call false   all three options false
//
// So the bare form is the RIGHT instrument for exactly two claims this track
// makes — a closed <details>, whose content is SKIPPED by content-visibility
// rather than removed (T-0517), and the `hidden` attribute — and the wrong one
// for any claim about what a person can actually see. T-0521 measured the cost:
// a rule setting `visibility: hidden` on the decision controls left an
// assertion literally named "is not visible" GREEN, and only the focus check
// one line later caught it.
//
// The dangerous direction is the POSITIVE assertion, which passes quietly while
// the element is transparent or visually hidden. A negative one — "the fold's
// body is not visible while it is closed" — is not weakened the same way: the
// bare form over-reports visibility there, so a regression fails loudly.
//
// THE RECT IS NOT READ — it is a rendering-lifecycle flush, and the call fails
// without it. `contentVisibilityAuto` is the one of the three options that does
// not answer out of computed style: it asks whether the element is inside a
// subtree the engine is currently SKIPPING, which is a fact Chrome settles
// during the rendering lifecycle rather than on demand. These snippets are
// synchronous, so a `<details>` opened on one line is asked about on the next
// with no frame in between, and the answer comes back stale.
//
// Measured on 2026-09-07 against this board's own detail panel, one option per
// fold so that each was the FIRST style-dependent read after its own reveal:
//
//   fold asked with { contentVisibilityAuto: true }   FALSE (and false again)
//   fold asked bare / visibilityProperty / opacityProperty   true
//   every fold, with any style read before the call    true, 5 of 5
//
// The element was `display: flex`, `visibility: visible`, `opacity: 1`,
// `content-visibility: visible`, in a 980x68 box, under a `::details-content`
// that computed to `content-visibility: visible` — visible by every other
// measure, and reported hidden by that one option alone. Without this line four
// assertions of the form "it came back when the fold was opened" go red on a
// page where nothing is wrong (T-0538). It is a flush, not a workaround for a
// weaker check: the options are still all three, and the proof that the call
// still SEES `visibility: hidden` and `opacity: 0` is in the same card.
//
// It is a SOURCE FRAGMENT and not a function because every caller is a string
// eval'd inside a real page by tools/screenshot.mjs; nothing in this process
// ever runs it. Interpolated into a snippet's prelude, it puts `reallyVisible`
// in scope for that whole snippet.
const REALLY_VISIBLE = `
  function reallyVisible(el){
    el.getBoundingClientRect();
    return el.checkVisibility({ visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true });
  }
`;

module.exports = { REALLY_VISIBLE };
