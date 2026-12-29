'use strict';

// What the board's own SSE frames make it read, in the order the requests go
// out. This is ONE product fact with TWO test files asking questions about it,
// and it lives here because two copies of it drifted apart (T-0545): T-0536
// added `/api/decision` to the `changed` frame, updated the copy in
// tests/ui-session.test.js, and left the copy in tests/ui-exit.test.js — which
// was in no focused set, so the card merged green and took `main` red.
//
// The consumers are tests/ui-session.test.js and tests/ui-exit.test.js. They are
// NOT asking the same question, and each keeps its own:
//   - ui-session asks which event triggers which reload — that `sessions`
//     reloads sessions ONLY and `changed` reloads the board. The list is its
//     subject, and it asks about the frames one at a time, order-insensitively.
//   - ui-exit asks that `shutdown` is a distinct THIRD event — that `changed`
//     and `sessions` still do their ordinary reloads across one another and
//     neither sets boardStopped. The list is a proxy for "reloads as usual"
//     there, which is exactly why that file should not hold an opinion of its
//     own about its contents.
//
// EDITING THIS LIST MOVES BOTH FILES AT ONCE. That is the point, and it is also
// the risk: it is edited because the product's contract changed and the reason
// below is rewritten with it, never to make a red test go green. Every entry
// carries why it is there, so dropping one means contradicting a written
// sentence rather than deleting a string.

// The `changed` frame, in issue order (onBoardEvent in ui/index.html):
//
//   /api/item, /api/decision — loadAttention(), in one Promise.all, so they go
//     out together. The nav's needs-decision count is a fact about BOTH stores
//     since T-0536: an item needs a decision when it is in the group and carries
//     no decision record, so a decision recorded in ANOTHER window has to lower
//     the badge in this one. A frame that is not about decisions therefore reads
//     the decision store, and dropping that read does not save a request — it
//     silently freezes the badge across windows.
//   /api/board — load(), the board itself. This is the read the frame is named
//     for; the two above ride it rather than opening a stream of their own.
const CHANGED_FRAME_READS = Object.freeze(['/api/item', '/api/decision', '/api/board']);

// The `sessions` frame. /api/board is cached against the backlog's mtime+size
// and a session starting or dying changes neither (T-0077), so this frame
// deliberately reads its own endpoint and nothing else.
const SESSIONS_FRAME_READS = Object.freeze(['/api/sessions']);

module.exports = { CHANGED_FRAME_READS, SESSIONS_FRAME_READS };
